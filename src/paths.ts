import fs from 'node:fs';
import path from 'node:path';

/** Raised when a caller-supplied path is unsafe or outside what the caller may touch. */
export class PathError extends Error {
  override name = 'PathError';
}

/**
 * Normalise a note path given by a caller into a clean, relative, forward-slash form.
 * Rejects empty paths, absolute paths, `..` segments and hidden (dot) segments.
 */
export function normalizeRel(input: unknown): string {
  if (typeof input !== 'string' || input.trim() === '') throw new PathError('path is empty');
  if (input.includes('\0')) throw new PathError('path contains a NUL byte');
  const s = input.trim().replace(/\\/g, '/');
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new PathError(`absolute paths are not allowed: ${input}`);
  const parts = s.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0) throw new PathError('path is empty');
  for (const p of parts) {
    if (p === '..') throw new PathError(`".." is not allowed in paths: ${input}`);
    if (p.startsWith('.')) throw new PathError(`hidden path segments are not allowed: ${input}`);
  }
  return parts.join('/');
}

export interface Resolved {
  rel: string;
  abs: string;
}

/**
 * Resolve a relative note path inside `root`. Every existing component is checked with lstat:
 * symbolic links are refused outright, so nothing can read or write through a link that leaves
 * (or might later leave) the notes folder.
 */
export function resolveInside(root: string, input: unknown): Resolved {
  const realRoot = fs.realpathSync(root);
  const rel = normalizeRel(input);
  let cur = realRoot;
  for (const part of rel.split('/')) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break; // the rest does not exist yet
    }
    if (st.isSymbolicLink()) throw new PathError(`symbolic links are not followed: ${rel}`);
  }
  const abs = path.join(realRoot, ...rel.split('/'));
  const back = path.relative(realRoot, abs);
  if (back.startsWith('..') || path.isAbsolute(back)) throw new PathError(`path leaves the notes folder: ${rel}`);
  return { rel, abs };
}

export function isUnder(rel: string, prefix: string): boolean {
  return rel === prefix || rel.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
}

/** Write a file atomically (temp file + rename), creating parent folders. */
export function writeFileAtomic(abs: string, text: string): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, abs);
}
