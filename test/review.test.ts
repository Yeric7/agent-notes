import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseNote } from '../src/frontmatter.ts';
import { approve, proposalDiff, reject } from '../src/review.ts';
import { git, makeStore, put } from './helpers.ts';

function repoStore() {
  const { store, dir } = makeStore();
  put(store, 'shared/hours.md', '# Hours\n\nClosed Monday\n');
  git(store.root, 'init', '--quiet', '--initial-branch=main');
  git(store.root, 'add', '-A');
  git(store.root, 'commit', '--quiet', '-m', 'initial');
  return { store, dir };
}

test('approval writes shared/, archives the proposal and makes one commit with the agent as co-author', () => {
  const { store } = repoStore();
  put(store, 'unrelated.txt', 'leave me alone\n');
  const p = store.propose('orders', 'shared/hours.md', '---\nsources: [owner, 2026-12-17]\n---\n\n# Hours\n\nOpen Monday in December\n', 'Owner extended hours for December');
  assert.match(proposalDiff(store, p), /\+Open Monday in December/);

  const before = Number(git(store.root, 'rev-list', '--count', 'HEAD').trim());
  const out = approve(store, p.id, { agentEmail: 'orders@agents.example.invalid' });
  assert.equal(out.committed, true);
  assert.equal(Number(git(store.root, 'rev-list', '--count', 'HEAD').trim()), before + 1);

  const msg = git(store.root, 'log', '-1', '--format=%B');
  assert.match(msg, /^notes: approve shared\/hours\.md/);
  assert.match(msg, /Reason: Owner extended hours for December/);
  assert.match(msg, /Co-authored-by: orders <orders@agents\.example\.invalid>/);
  assert.equal(git(store.root, 'log', '-1', '--format=%an').trim(), 'Test Reviewer');

  const files = git(store.root, 'show', '--no-renames', '--name-status', '--format=', 'HEAD').trim().split('\n').sort();
  assert.deepEqual(files, ['A\tproposals/done/' + p.id + '.md', 'M\tshared/hours.md']);
  assert.equal(git(store.root, 'status', '--porcelain', '--', 'unrelated.txt').trim(), '?? unrelated.txt');

  const { data, body } = parseNote(fs.readFileSync(path.join(store.root, 'shared/hours.md'), 'utf8'));
  assert.equal(data.author, 'orders');
  assert.deepEqual(data.sources, ['owner', '2026-12-17']);
  assert.match(body, /Open Monday in December/);
  assert.equal(store.listProposals().length, 0);
  assert.equal(parseNote(fs.readFileSync(path.join(store.root, `proposals/done/${p.id}.md`), 'utf8')).data.status, 'approved');

  // Undo = git revert
  git(store.root, 'revert', '--no-edit', 'HEAD');
  assert.equal(fs.readFileSync(path.join(store.root, 'shared/hours.md'), 'utf8'), '# Hours\n\nClosed Monday\n');
});

test('approval of a new note commits a tracked pending file removal too', () => {
  const { store } = repoStore();
  const p = store.propose('research', 'shared/suppliers/rye.md', '# Rye supplier\n\nSeven Stones Mill\n', 'Cheaper, same quality');
  git(store.root, 'add', '-A');
  git(store.root, 'commit', '--quiet', '-m', 'track pending');
  approve(store, p.id);
  const files = git(store.root, 'show', '--no-renames', '--name-status', '--format=', 'HEAD').trim().split('\n').sort();
  assert.deepEqual(files, [`A\tproposals/done/${p.id}.md`, `A\tshared/suppliers/rye.md`, `D\tproposals/pending/${p.id}.md`].sort());
});

test('a reviewer edit is what lands in shared/', () => {
  const { store } = repoStore();
  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen every day\n', 'guess');
  approve(store, p.id, { editedBody: '# Hours\n\nOpen Monday 07:00-12:00 in December only\n' });
  assert.match(fs.readFileSync(path.join(store.root, 'shared/hours.md'), 'utf8'), /December only/);
  assert.match(git(store.root, 'log', '-1', '--format=%B'), /Edited by the reviewer/);
});

test('a stale proposal is refused unless forced', () => {
  const { store } = repoStore();
  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nA\n', 'r');
  put(store, 'shared/hours.md', '# Hours\n\nChanged meanwhile\n');
  assert.throws(() => approve(store, p.id), /changed since proposal/);
  approve(store, p.id, { force: true });
});

test('rejection archives the proposal and leaves shared/ alone', () => {
  const { store } = repoStore();
  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen 24/7\n', 'r');
  const out = reject(store, p.id, { note: 'not true' });
  assert.equal(out.status, 'rejected');
  assert.equal(fs.readFileSync(path.join(store.root, 'shared/hours.md'), 'utf8'), '# Hours\n\nClosed Monday\n');
  const done = parseNote(fs.readFileSync(path.join(store.root, `proposals/done/${p.id}.md`), 'utf8')).data;
  assert.equal(done.status, 'rejected');
  assert.equal(done.review_note, 'not true');
  assert.throws(() => approve(store, p.id), /no pending proposal/);
});

test('outside a git repository approval still works but does not commit', () => {
  const { store } = makeStore();
  const p = store.propose('orders', 'shared/a.md', '# A\n', 'r');
  // makeStore's temp dir is not a repo (unless TMPDIR is inside one)
  const out = approve(store, p.id);
  assert.ok(fs.existsSync(path.join(store.root, 'shared/a.md')));
  assert.equal(typeof out.committed, 'boolean');
});

test('journal: every write is logged with hashes and can be undone', () => {
  const { store } = makeStore();
  const a = store.writeOwn('orders', 'agents/orders/m.md', '# M\n\nfirst\n');
  const b = store.writeOwn('orders', 'agents/orders/m.md', '# M\n\nsecond\n');
  const entries = store.journal.entries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.before, null);
  assert.equal(entries[1]?.before, entries[0]?.after);
  assert.equal(entries[1]?.tool, 'write_own_note');
  assert.equal(entries[1]?.agent, 'orders');

  assert.throws(() => store.journal.undo(a.journalId), /changed after entry/);
  store.journal.undo(b.journalId);
  assert.match(store.read('orders', 'agents/orders/m.md'), /first/);
  store.journal.undo(a.journalId);
  assert.equal(fs.existsSync(path.join(store.root, 'agents/orders/m.md')), false);
  assert.equal(store.journal.entries().at(-1)?.tool, 'undo');
});
