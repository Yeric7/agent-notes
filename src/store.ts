import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildNote, parseNote, serializeNote, sourcesFrom, titleFrom } from './frontmatter.ts';
import { Journal, sha256 } from './journal.ts';
import { PathError, isUnder, normalizeRel, resolveInside } from './paths.ts';
import { validAgentName } from './config.ts';

export const SHARED = 'shared';
export const AGENTS = 'agents';
export const PENDING = 'proposals/pending';
export const DONE = 'proposals/done';
export const MAX_NOTE_BYTES = 256 * 1024;

export interface NoteInfo {
  path: string;
  title: string;
}

export interface SearchHit extends NoteInfo {
  score: number;
  snippet: string;
}

export interface Proposal {
  id: string;
  path: string;
  target: string;
  author: string;
  reason: string;
  created: string;
  baseHash: string | null;
  title: string;
  sources?: string[];
  body: string;
}

/** Lowercase and strip diacritics, so "creme brulee" matches "Crème brûlée". */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

export class NoteStore {
  readonly root: string;
  readonly journal: Journal;
  readonly now: () => Date;

  constructor(root: string, opts: { now?: () => Date } = {}) {
    fs.mkdirSync(root, { recursive: true });
    this.root = fs.realpathSync(root);
    this.now = opts.now ?? (() => new Date());
    this.journal = new Journal(this.root, this.now);
  }

  ensureLayout(): void {
    for (const d of [SHARED, AGENTS, PENDING, DONE]) fs.mkdirSync(path.join(this.root, d), { recursive: true });
  }

  ownFolder(agent: string): string {
    if (!validAgentName(agent)) throw new Error(`invalid agent name: ${agent}`);
    return `${AGENTS}/${agent}`;
  }

  /** What an agent may read: shared/, proposals/, and its own folder. Not other agents' folders. */
  canRead(agent: string, rel: string): boolean {
    return isUnder(rel, SHARED) || isUnder(rel, 'proposals') || isUnder(rel, this.ownFolder(agent));
  }

  private requireReadable(agent: string, input: unknown): { rel: string; abs: string } {
    const r = resolveInside(this.root, input);
    if (!this.canRead(agent, r.rel)) {
      throw new PathError(`"${r.rel}" is outside what ${agent} may read (shared/, proposals/, ${this.ownFolder(agent)}/)`);
    }
    return r;
  }

  private walk(relDir: string): string[] {
    const out: string[] = [];
    let start: { rel: string; abs: string };
    try {
      start = resolveInside(this.root, relDir);
    } catch {
      return out;
    }
    const visit = (rel: string, abs: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const childRel = `${rel}/${e.name}`;
        const childAbs = path.join(abs, e.name);
        if (e.isDirectory()) visit(childRel, childAbs);
        else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(childRel);
      }
    };
    if (fs.existsSync(start.abs) && fs.lstatSync(start.abs).isDirectory()) visit(start.rel, start.abs);
    return out;
  }

  private info(rel: string): NoteInfo {
    const text = fs.readFileSync(path.join(this.root, rel), 'utf8');
    const { data, body } = parseNote(text);
    return { path: rel, title: titleFrom(data, body, rel) };
  }

  list(agent: string, folder?: string): NoteInfo[] {
    const roots = folder === undefined || folder === '' ? [SHARED, this.ownFolder(agent)] : [this.requireReadable(agent, folder).rel];
    return roots.flatMap((r) => this.walk(r)).map((p) => this.info(p));
  }

  read(agent: string, input: unknown): string {
    const { rel, abs } = this.requireReadable(agent, input);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`no such note: ${rel}`);
    return fs.readFileSync(abs, 'utf8');
  }

  /** Plain-text search over shared/ and the caller's own folder. All query words must appear. */
  search(agent: string, query: string, limit = 20): SearchHit[] {
    const terms = fold(query).split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const hits: SearchHit[] = [];
    for (const rel of [...this.walk(SHARED), ...this.walk(this.ownFolder(agent))]) {
      const text = fs.readFileSync(path.join(this.root, rel), 'utf8');
      const { data, body } = parseNote(text);
      const title = titleFrom(data, body, rel);
      const hay = fold(`${title}\n${body}`);
      if (!terms.every((t) => hay.includes(t))) continue;
      let score = 0;
      for (const t of terms) {
        score += hay.split(t).length - 1;
        if (fold(title).includes(t)) score += 5;
      }
      hits.push({ path: rel, title, score, snippet: snippet(body, terms) });
    }
    return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
  }

  private checkText(text: unknown): string {
    if (typeof text !== 'string') throw new Error('text must be a string');
    if (Buffer.byteLength(text, 'utf8') > MAX_NOTE_BYTES) throw new Error(`note is larger than ${MAX_NOTE_BYTES} bytes`);
    return text;
  }

  private requireMd(rel: string): void {
    if (!rel.toLowerCase().endsWith('.md')) throw new PathError(`notes must be Markdown files ending in .md: ${rel}`);
  }

  /** Write a note inside `agents/<agent>/`. Anything else is refused. */
  writeOwn(agent: string, input: unknown, text: unknown): { path: string; journalId: string } {
    const own = this.ownFolder(agent);
    const { rel } = resolveInside(this.root, input);
    if (!isUnder(rel, own) || rel === own) {
      throw new PathError(`${agent} may only write inside ${own}/ (got "${rel}"); use propose_note for shared/`);
    }
    this.requireMd(rel);
    const stored = buildNote(this.checkText(text), rel, agent, this.now().toISOString());
    const entry = this.journal.write(agent, 'write_own_note', rel, stored);
    return { path: rel, journalId: entry.id };
  }

  /** Record a proposed change to shared/. Never touches shared/ itself. */
  propose(agent: string, input: unknown, text: unknown, reason: unknown): Proposal {
    this.ownFolder(agent);
    const { rel, abs } = resolveInside(this.root, input);
    if (!isUnder(rel, SHARED) || rel === SHARED) throw new PathError(`proposals must target a note under shared/ (got "${rel}")`);
    this.requireMd(rel);
    if (typeof reason !== 'string' || !reason.trim()) throw new Error('a reason is required');
    const { data, body } = parseNote(this.checkText(text));
    const created = this.now().toISOString();
    const stamp = created.replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
    const id = `${stamp}-${agent}-${crypto.randomUUID()}`;
    const proposal: Proposal = {
      id,
      path: `${PENDING}/${id}.md`,
      target: rel,
      author: agent,
      reason: reason.trim(),
      created,
      baseHash: fs.existsSync(abs) ? sha256(fs.readFileSync(abs, 'utf8')) : null,
      title: titleFrom(data, body, rel),
      sources: sourcesFrom(data),
      body,
    };
    this.journal.write(agent, 'propose_note', proposal.path, proposalText(proposal), undefined, { exclusive: true });
    return proposal;
  }

  listProposals(): Proposal[] {
    return this.walk(PENDING).map((p) => readProposal(path.join(this.root, p), p));
  }

  getProposal(id: string): Proposal {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`bad proposal id: ${id}`);
    const rel = `${PENDING}/${id}.md`;
    const { abs } = resolveInside(this.root, rel);
    if (!fs.existsSync(abs)) throw new Error(`no pending proposal ${id}`);
    return readProposal(abs, rel);
  }
}

export function proposalText(p: Proposal, extra: Record<string, unknown> = {}): string {
  const fm: Record<string, unknown> = {
    id: p.id,
    target: p.target,
    author: p.author,
    reason: p.reason,
    created: p.created,
    base_hash: p.baseHash,
    title: p.title,
    sources: p.sources,
    ...extra,
  };
  return serializeNote(fm, p.body);
}

function readProposal(abs: string, rel: string): Proposal {
  const { data, body } = parseNote(fs.readFileSync(abs, 'utf8'));
  const str = (k: string): string => (typeof data[k] === 'string' ? (data[k] as string) : '');
  return {
    id: str('id'),
    path: rel,
    target: normalizeRel(str('target')),
    author: str('author'),
    reason: str('reason'),
    created: str('created'),
    baseHash: typeof data.base_hash === 'string' ? data.base_hash : null,
    title: str('title'),
    sources: sourcesFrom(data),
    body,
  };
}

function snippet(body: string, terms: string[]): string {
  const lines = body.split('\n').filter((l) => l.trim());
  let line = lines[0] ?? '';
  let best = 0;
  for (const l of lines) {
    const n = terms.filter((t) => fold(l).includes(t)).length;
    if (n > best) [best, line] = [n, l];
  }
  const s = line.trim();
  return s.length > 200 ? s.slice(0, 197) + '...' : s;
}
