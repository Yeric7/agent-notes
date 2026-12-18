import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { serializeNote } from './frontmatter.ts';
import { type JournalEntry, sha256 } from './journal.ts';
import { resolveInside } from './paths.ts';
import { DONE, type NoteStore, type Proposal, proposalText } from './store.ts';

export interface ReviewOptions {
  /** Who is deciding, as written in the done/ record. Defaults to "human". */
  reviewer?: string;
  /** Email for the agent's Co-authored-by trailer. */
  agentEmail?: string;
  /** Replace the proposed body with this (the reviewer's edit). */
  editedBody?: string;
  /** Approve even if the shared note changed since the proposal was made. */
  force?: boolean;
  /** Commit to git if the notes folder is inside a repository. Default true. */
  commit?: boolean;
}

export interface Outcome {
  proposal: Proposal;
  status: 'approved' | 'rejected';
  committed: boolean;
  commitMessage?: string;
}

/** The note text that approving `p` would write to shared/. */
export function approvedText(p: Proposal, updated: string, body = p.body): string {
  return serializeNote({ title: p.title, updated, author: p.author, sources: p.sources }, body);
}

export function currentText(store: NoteStore, p: Proposal): string | null {
  const { abs } = resolveInside(store.root, p.target);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
}

export function isStale(store: NoteStore, p: Proposal): boolean {
  const cur = currentText(store, p);
  return (cur === null ? null : sha256(cur)) !== p.baseHash;
}

export function proposalDiff(store: NoteStore, p: Proposal, body = p.body): string {
  const before = currentText(store, p) ?? '';
  const after = approvedText(p, store.now().toISOString(), body);
  return createTwoFilesPatch(before ? `a/${p.target}` : '/dev/null', `b/${p.target}`, before, after, '', '', { context: 3 });
}

export function approve(store: NoteStore, id: string, opts: ReviewOptions = {}): Outcome {
  const p = store.getProposal(id);
  if (isStale(store, p) && !opts.force) {
    throw new StaleProposalError(`${p.target} changed since proposal ${id} was made; review the new diff and approve with --force`);
  }
  const reviewer = opts.reviewer ?? 'human';
  const edited = opts.editedBody !== undefined && opts.editedBody !== p.body;
  const decided = store.now().toISOString();
  const message = [
    `notes: approve ${p.target}`,
    '',
    `Proposed by agent "${p.author}" (proposal ${p.id}).`,
    `Reason: ${p.reason}`,
    ...(edited ? ['Edited by the reviewer before approval.'] : []),
    '',
    `Co-authored-by: ${p.author} <${opts.agentEmail ?? `${p.author}@agent-notes.invalid`}>`,
  ].join('\n');
  const committed = decide(store, p, opts, message, (log) => {
    log.push(store.journal.write(reviewer, 'approve', p.target, approvedText(p, decided, edited ? opts.editedBody : p.body), id));
    moveToDone(store, p, reviewer, { status: 'approved', decided, edited_by_reviewer: edited || undefined }, log, edited ? opts.editedBody : undefined);
  }, [p.target]);
  return { proposal: p, status: 'approved', committed, commitMessage: message };
}

export function reject(store: NoteStore, id: string, opts: ReviewOptions & { note?: string } = {}): Outcome {
  const p = store.getProposal(id);
  const reviewer = opts.reviewer ?? 'human';
  const message = [`notes: reject proposal for ${p.target}`, '', `Proposed by agent "${p.author}" (proposal ${p.id}).`, `Reason given: ${p.reason}`, ...(opts.note ? [`Review note: ${opts.note}`] : [])].join('\n');
  const committed = decide(store, p, opts, message, (log) => {
    moveToDone(store, p, reviewer, { status: 'rejected', decided: store.now().toISOString(), review_note: opts.note || undefined }, log);
  }, []);
  return { proposal: p, status: 'rejected', committed, commitMessage: message };
}

export class StaleProposalError extends Error {
  override name = 'StaleProposalError';
}

/**
 * Apply a decision and commit it as one unit. Only this proposal's files are committed (its
 * target, its pending file and its done file), never the rest of proposals/. If anything
 * fails, including the git commit (missing identity, a hook), every file written is restored
 * from the journal, the index is reset for those paths, and the proposal stays pending.
 */
function decide(store: NoteStore, p: Proposal, opts: ReviewOptions, message: string, apply: (log: JournalEntry[]) => void, extraPaths: string[]): boolean {
  const paths = [...extraPaths, p.path, `${DONE}/${p.id}.md`];
  const log: JournalEntry[] = [];
  try {
    apply(log);
    return opts.commit === false ? false : gitCommit(store.root, paths, message);
  } catch (err) {
    for (const e of log.reverse()) {
      try {
        store.journal.undo(e.id, { force: true, by: 'rollback' });
      } catch {
        // keep restoring the others; the journal still holds every version
      }
    }
    if (inGitRepo(store.root)) unstage(store.root, paths);
    throw new Error(`${p.id}: nothing changed, the proposal is still pending. Cause: ${(err as Error).message.trim()}`);
  }
}

function moveToDone(store: NoteStore, p: Proposal, reviewer: string, extra: Record<string, unknown>, log: JournalEntry[], body?: string): void {
  const doneRel = `${DONE}/${p.id}.md`;
  log.push(store.journal.write(reviewer, String(extra.status), doneRel, proposalText({ ...p, body: body ?? p.body }, { ...extra, reviewer }), p.id, { exclusive: true }));
  log.push(store.journal.write(reviewer, String(extra.status), p.path, null, p.id));
}

function unstage(root: string, paths: string[]): void {
  try {
    git(root, ['reset', '--quiet', '--', ...paths]);
  } catch {
    try {
      git(root, ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '--', ...paths]); // no HEAD yet
    } catch {
      // nothing staged
    }
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function inGitRepo(dir: string): boolean {
  try {
    return git(dir, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Stage and commit exactly the given paths (relative to the notes folder). Other staged or
 * modified files in the repository are left alone. Returns false if not in a git repo.
 */
export function gitCommit(root: string, paths: string[], message: string): boolean {
  if (!inGitRepo(root)) return false;
  const existing = paths.filter((p) => fs.existsSync(path.join(root, p)) || tracked(root, p));
  git(root, ['add', '-A', '--', ...existing]);
  git(root, ['commit', '--quiet', '-m', message, '--', ...existing]);
  return true;
}

function tracked(root: string, p: string): boolean {
  try {
    return git(root, ['ls-files', '--', p]).trim() !== '';
  } catch {
    return false;
  }
}
