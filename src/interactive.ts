import { execFileSync } from 'node:child_process';
import { StaleProposalError, approve, isStale, proposalDiff, reject } from './review.ts';
import type { NoteStore, Proposal } from './store.ts';

/** Terminal input/output, injected so the review loop can be tested without a TTY. */
export interface ReviewIO {
  ask(question: string): Promise<string>;
  log(line: string): void;
  edit(text: string): string;
  paint?(code: string, s: string): string;
}

export interface ReviewSummary {
  approved: string[];
  rejected: string[];
  skipped: string[];
}

function report(io: ReviewIO, o: { status: string; committed: boolean; proposal: Proposal }, root: string): void {
  io.log(`${o.status}: ${o.proposal.id} -> ${o.proposal.target}`);
  if (o.committed) io.log(`committed: ${execFileSync('git', ['log', '-1', '--format=%h %s'], { cwd: root, encoding: 'utf8' }).trim()}`);
  else io.log('not committed: the notes folder is not in a git repository');
}

function printDiff(io: ReviewIO, d: string): void {
  const paint = io.paint ?? ((_c: string, s: string) => s);
  for (const line of d.split('\n').filter((l) => !l.startsWith('====') && !l.startsWith('Index:'))) {
    if (line.startsWith('+') && !line.startsWith('+++')) io.log(paint('32', line));
    else if (line.startsWith('-') && !line.startsWith('---')) io.log(paint('31', line));
    else if (line.startsWith('@@')) io.log(paint('36', line));
    else io.log(line);
  }
}

/**
 * Walk through pending proposals. Approval is never forced silently: if the shared note changed
 * (before the prompt or while it was open), the refreshed diff is shown and the reviewer must
 * answer "y" to approve over the current version.
 */
export async function reviewInteractive(store: NoteStore, io: ReviewIO, emailFor: (agent: string) => string | undefined = () => undefined): Promise<ReviewSummary> {
  const summary: ReviewSummary = { approved: [], rejected: [], skipped: [] };
  const paint = io.paint ?? ((_c: string, s: string) => s);
  const pending = store.listProposals();
  if (pending.length === 0) {
    io.log('No pending proposals.');
    return summary;
  }
  for (const p of pending) {
    io.log('\n' + paint('1', `Proposal ${p.id}`));
    io.log(`  author: ${p.author}\n  target: ${p.target}\n  reason: ${p.reason}\n  created: ${p.created}`);
    if (isStale(store, p)) io.log(paint('33', '  warning: the shared note changed since this was proposed; the diff is against the current version'));
    let body = p.body;
    printDiff(io, proposalDiff(store, p, body));
    let done = false;
    while (!done) {
      const a = (await io.ask('[a]pprove, [r]eject, [e]dit, [s]kip, [q]uit? ')).trim().toLowerCase();
      if (a === 'q') {
        summary.skipped.push(p.id);
        return summary;
      }
      if (a === 's' || a === '') {
        summary.skipped.push(p.id);
        done = true;
      } else if (a === 'e') {
        body = io.edit(body);
        printDiff(io, proposalDiff(store, p, body));
      } else if (a === 'a') {
        try {
          report(io, approve(store, p.id, { editedBody: body, agentEmail: emailFor(p.author) }), store.root);
          summary.approved.push(p.id);
          done = true;
        } catch (err) {
          if (!(err instanceof StaleProposalError)) throw err;
          io.log(paint('33', `${p.target} changed since this proposal was made. Diff against the current version:`));
          printDiff(io, proposalDiff(store, p, body));
          const yes = (await io.ask('Approve over the current version? [y/N] ')).trim().toLowerCase();
          if (yes === 'y' || yes === 'yes') {
            report(io, approve(store, p.id, { editedBody: body, force: true, agentEmail: emailFor(p.author) }), store.root);
            summary.approved.push(p.id);
            done = true;
          }
        }
      } else if (a === 'r') {
        const note = await io.ask('Optional note for the record: ');
        report(io, reject(store, p.id, { note: note.trim() }), store.root);
        summary.rejected.push(p.id);
        done = true;
      }
    }
  }
  return summary;
}
