import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertInternal, resolveInside, writeFileAtomic } from './paths.ts';

export interface JournalEntry {
  id: string;
  time: string;
  agent: string;
  tool: string;
  path: string;
  before: string | null;
  after: string | null;
  ref?: string;
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Append-only write log (`journal.jsonl`) plus a content-addressed copy of every version
 * (`.history/objects/<sha256>`), so any single write can be undone.
 */
export class Journal {
  readonly root: string;
  readonly file: string;
  readonly objects: string;
  private now: () => Date;

  constructor(root: string, now: () => Date = () => new Date()) {
    this.root = root;
    this.file = path.join(root, 'journal.jsonl');
    this.objects = path.join(root, '.history', 'objects');
    this.now = now;
  }

  /** Re-checked before every use: a link planted later must not redirect the journal or objects. */
  private journalFile(): string {
    return assertInternal(this.root, ['journal.jsonl'], 'file');
  }

  private objectFile(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`bad object hash: ${hash}`);
    assertInternal(this.root, ['.history', 'objects'], 'dir');
    return assertInternal(this.root, ['.history', 'objects', hash], 'file');
  }

  private store(text: string): string {
    const h = sha256(text);
    const p = this.objectFile(h);
    if (!fs.existsSync(p)) writeFileAtomic(p, text);
    return h;
  }

  readObject(hash: string): string {
    return fs.readFileSync(this.objectFile(hash), 'utf8');
  }

  entries(): JournalEntry[] {
    const file = this.journalFile();
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as JournalEntry);
  }

  /**
   * Write (or, with `text === null`, remove) one file inside the notes folder and log it.
   * `rel` must already be validated by the caller's policy; it is resolved again here.
   * Both versions are stored first; if the journal line cannot be appended, the file is put
   * back as it was and the error is raised, so no change ever exists without its entry.
   * With `exclusive`, an existing file is never replaced.
   */
  write(agent: string, tool: string, rel: string, text: string | null, ref?: string, opts: { exclusive?: boolean } = {}): JournalEntry {
    const { rel: clean, abs } = resolveInside(this.root, rel);
    const journal = this.journalFile();
    const previous = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    if (opts.exclusive && previous !== null) throw new Error(`refusing to replace existing file ${clean}`);
    const before = previous === null ? null : this.store(previous);
    const after = text === null ? null : this.store(text);
    const entry: JournalEntry = {
      id: `${this.now().getTime().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      time: this.now().toISOString(),
      agent,
      tool,
      path: clean,
      before,
      after,
      ...(ref ? { ref } : {}),
    };

    if (text === null) {
      if (previous !== null) fs.unlinkSync(abs);
    } else if (opts.exclusive) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, { encoding: 'utf8', flag: 'wx' });
    } else {
      writeFileAtomic(abs, text);
    }

    try {
      fs.appendFileSync(journal, JSON.stringify(entry) + '\n', 'utf8');
    } catch (err) {
      if (previous === null) fs.rmSync(abs, { force: true });
      else writeFileAtomic(abs, previous);
      throw new Error(`could not append to journal.jsonl, change to ${clean} rolled back: ${(err as Error).message}`);
    }
    return entry;
  }

  /**
   * Restore the version a journal entry replaced. Refuses if the file changed since that entry,
   * unless `force` is set. The undo is itself journaled, so it can be undone too.
   */
  undo(id: string, opts: { force?: boolean; by?: string } = {}): JournalEntry {
    const entry = this.entries().find((e) => e.id === id);
    if (!entry) throw new Error(`no journal entry with id ${id}`);
    const { abs } = resolveInside(this.root, entry.path);
    const current = fs.existsSync(abs) ? sha256(fs.readFileSync(abs, 'utf8')) : null;
    if (current !== entry.after && !opts.force) {
      throw new Error(`${entry.path} changed after entry ${id}; undo later entries first or pass --force`);
    }
    const previous = entry.before === null ? null : this.readObject(entry.before);
    return this.write(opts.by ?? 'human', 'undo', entry.path, previous, id);
  }
}
