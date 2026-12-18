import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NoteStore } from '../src/store.ts';

export const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Reviewer',
  GIT_AUTHOR_EMAIL: 'reviewer@example.invalid',
  GIT_COMMITTER_NAME: 'Test Reviewer',
  GIT_COMMITTER_EMAIL: 'reviewer@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
};

// review.ts shells out to git with the inherited environment.
Object.assign(process.env, gitEnv);

export function tmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notes-test-')));
}

export function makeStore(): { store: NoteStore; dir: string } {
  const dir = tmpDir();
  const store = new NoteStore(path.join(dir, 'notes'));
  store.ensureLayout();
  return { store, dir };
}

export function put(store: NoteStore, rel: string, text: string): void {
  const abs = path.join(store.root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
}

export function writeConfig(dir: string, body: string): string {
  const file = path.join(dir, 'agent-notes.yaml');
  fs.writeFileSync(file, body);
  return file;
}
