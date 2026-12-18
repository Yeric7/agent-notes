// One regression test per issue found in the first independent review.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mock, test } from 'node:test';
import { reviewInteractive } from '../src/interactive.ts';
import { approve } from '../src/review.ts';
import { createHttpServer } from '../src/server.ts';
import { NoteStore } from '../src/store.ts';
import { git, makeStore, put, tmpDir, writeConfig } from './helpers.ts';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function repoStore(): NoteStore {
  const { store } = makeStore();
  put(store, 'shared/hours.md', '# Hours\n\nClosed Monday\n');
  git(store.root, 'init', '--quiet', '--initial-branch=main');
  git(store.root, 'add', '-A');
  git(store.root, 'commit', '--quiet', '-m', 'initial');
  return store;
}

const read = (store: NoteStore, rel: string): string => fs.readFileSync(path.join(store.root, rel), 'utf8');

test('1. a failed journal append rolls the write back', { skip: isRoot && 'root ignores file permissions' }, () => {
  const { store } = makeStore();
  store.writeOwn('orders', 'agents/orders/m.md', '# M\n\nfirst\n');
  const before = read(store, 'agents/orders/m.md');
  fs.chmodSync(store.journal.file, 0o444);
  try {
    assert.throws(() => store.writeOwn('orders', 'agents/orders/m.md', '# M\n\nsecond\n'), /rolled back/);
    assert.equal(read(store, 'agents/orders/m.md'), before);
    assert.throws(() => store.writeOwn('orders', 'agents/orders/new.md', '# New\n'), /rolled back/);
    assert.equal(fs.existsSync(path.join(store.root, 'agents/orders/new.md')), false);
    assert.throws(() => store.propose('orders', 'shared/x.md', '# X\n', 'r'), /rolled back/);
    assert.equal(store.listProposals().length, 0);
  } finally {
    fs.chmodSync(store.journal.file, 0o644);
  }
  assert.equal(store.journal.entries().length, 1);
});

test('2. symlinked journal or object store is refused, nothing escapes the folder', () => {
  const outside = tmpDir();

  const a = makeStore().store;
  fs.mkdirSync(path.join(a.root, '.history'));
  fs.symlinkSync(outside, path.join(a.root, '.history', 'objects'));
  assert.throws(() => a.writeOwn('orders', 'agents/orders/m.md', '# M\n'), /symbolic link/);

  const b = makeStore().store;
  fs.symlinkSync(outside, path.join(b.root, '.history'));
  assert.throws(() => b.writeOwn('orders', 'agents/orders/m.md', '# M\n'), /symbolic link/);

  const c = makeStore().store;
  const target = path.join(outside, 'stolen.jsonl');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, c.journal.file);
  assert.throws(() => c.writeOwn('orders', 'agents/orders/m.md', '# M\n'), /symbolic link/);
  assert.throws(() => c.journal.entries(), /symbolic link/);

  assert.deepEqual(fs.readdirSync(outside), ['stolen.jsonl']);
  assert.equal(fs.readFileSync(target, 'utf8'), '');
  for (const s of [a, b, c]) assert.equal(fs.existsSync(path.join(s.root, 'agents/orders/m.md')), false);
});

test('3. two agents with the same HTTP token are refused at startup', () => {
  const { store, dir } = makeStore();
  const cfg = writeConfig(dir, `agents:\n  reader: { autonomy: read, token_env: T_A }\n  writer: { autonomy: write, token_env: T_B }\n`);
  const same = 'shared-token-0123456789';
  assert.throws(() => createHttpServer({ configFile: cfg, notesDir: store.root, env: { T_A: same, T_B: same } }), /same token/);
  assert.throws(() => createHttpServer({ configFile: cfg, notesDir: store.root, env: { T_A: 'short', T_B: 'writer-token-0123456789' } }), /shorter than 16/);
});

test('4. interactive review does not force a stale approval; it shows the new diff and asks', async () => {
  const store = repoStore();
  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen Monday\n', 'owner said so');
  const lines: string[] = [];
  const script = (answers: string[], onFirst?: () => void) => {
    let n = 0;
    return {
      ask: async () => {
        if (n === 0) onFirst?.();
        return answers[n++] ?? 'q';
      },
      log: (l: string) => lines.push(l),
      edit: (t: string) => t,
    };
  };

  // The shared note changes while the prompt is open; the reviewer declines the override.
  const first = await reviewInteractive(store, script(['a', 'n', 's'], () => put(store, 'shared/hours.md', '# Hours\n\nClosed Monday and Tuesday\n')));
  assert.deepEqual(first.approved, []);
  assert.equal(read(store, 'shared/hours.md'), '# Hours\n\nClosed Monday and Tuesday\n');
  assert.equal(store.listProposals().length, 1);
  assert.ok(lines.some((l) => /changed since this proposal/.test(l)));
  assert.ok(lines.includes('-Closed Monday and Tuesday'), 'refreshed diff is shown');

  // Explicit "y" approves over the current version.
  const second = await reviewInteractive(store, script(['a', 'y']));
  assert.deepEqual(second.approved, [p.id]);
  assert.match(read(store, 'shared/hours.md'), /Open Monday/);
});

test('5. approving one proposal commits only that proposal\'s files', () => {
  const store = repoStore();
  const a = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen Monday\n', 'a');
  const b = store.propose('research', 'shared/rye.md', '# Rye\n', 'b');
  git(store.root, 'add', '-A');
  git(store.root, 'commit', '--quiet', '-m', 'track both pending');
  const c = store.propose('research', 'shared/flour.md', '# Flour\n', 'c'); // untracked
  fs.appendFileSync(path.join(store.root, b.path), '\nreviewer scribble\n'); // unrelated edit under proposals/

  approve(store, a.id);
  const files = git(store.root, 'show', '--no-renames', '--name-status', '--format=', 'HEAD').trim().split('\n').sort();
  assert.deepEqual(files, [`A\tproposals/done/${a.id}.md`, `D\tproposals/pending/${a.id}.md`, 'M\tshared/hours.md'].sort());
  const status = git(store.root, 'status', '--porcelain', '--', 'proposals', 'shared').split('\n').filter(Boolean).sort();
  assert.deepEqual(status, [` M ${b.path}`, `?? ${c.path}`].sort());
});

test('6. a failing commit rolls the approval back and leaves the proposal pending', () => {
  const store = repoStore();
  const hook = path.join(store.root, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });

  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen Monday\n', 'r');
  const q = store.propose('orders', 'shared/new.md', '# New\n', 'r');
  for (const id of [p.id, q.id]) assert.throws(() => approve(store, id), /still pending.*hook says no/s);
  assert.equal(read(store, 'shared/hours.md'), '# Hours\n\nClosed Monday\n');
  assert.equal(fs.existsSync(path.join(store.root, 'shared/new.md')), false);
  assert.equal(fs.readdirSync(path.join(store.root, 'proposals/done')).length, 0);
  assert.deepEqual(store.listProposals().map((x) => x.id).sort(), [p.id, q.id].sort());
  assert.equal(git(store.root, 'diff', '--cached', '--name-only').trim(), '', 'nothing left staged');

  fs.rmSync(hook);
  assert.equal(approve(store, p.id).committed, true);
  assert.match(read(store, 'shared/hours.md'), /Open Monday/);
});

test('7. proposal ids use a UUID and an id collision never overwrites a pending proposal', () => {
  const now = new Date('2026-12-18T10:00:00.000Z');
  const { store: s0 } = makeStore();
  const store = new NoteStore(s0.root, { now: () => now });
  const p = store.propose('orders', 'shared/a.md', '# A\n', 'first');
  assert.match(p.id, /^20261218T100000-orders-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const fixed = '00000000-0000-4000-8000-000000000000';
  const m = mock.method(crypto, 'randomUUID', () => fixed);
  try {
    const q = store.propose('orders', 'shared/b.md', '# B\n', 'second');
    const before = read(store, q.path);
    assert.throws(() => store.propose('orders', 'shared/c.md', '# C\n', 'third'), /refusing to replace/);
    assert.equal(read(store, q.path), before);
  } finally {
    m.mock.restore();
  }
  assert.equal(store.listProposals().length, 2);
});
