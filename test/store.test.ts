import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseNote } from '../src/frontmatter.ts';
import { normalizeRel } from '../src/paths.ts';
import { fold } from '../src/store.ts';
import { makeStore, put, tmpDir } from './helpers.ts';

test('own-folder isolation: an agent writes only inside agents/<self>/', () => {
  const { store } = makeStore();
  const ok = store.writeOwn('orders', 'agents/orders/memory.md', '# Memory\n\n- fact\n');
  assert.equal(ok.path, 'agents/orders/memory.md');
  assert.throws(() => store.writeOwn('orders', 'agents/research/memory.md', 'x'), /may only write inside agents\/orders/);
  assert.throws(() => store.writeOwn('orders', 'agents/orders-evil/memory.md', 'x'), /may only write inside/);
  assert.throws(() => store.writeOwn('orders', 'agents/orders', 'x'), /may only write inside/);
  assert.throws(() => store.writeOwn('orders', 'agents/orders/notes.txt', 'x'), /\.md/);
  assert.equal(fs.existsSync(path.join(store.root, 'agents/research/memory.md')), false);
});

test('own-folder isolation: an agent cannot read or search another agent\'s folder', () => {
  const { store } = makeStore();
  store.writeOwn('research', 'agents/research/private.md', '# Mill prices\n\nHollowbrook quote: 1.10 per kg\n');
  assert.throws(() => store.read('orders', 'agents/research/private.md'), /outside what orders may read/);
  assert.throws(() => store.list('orders', 'agents/research'), /outside what orders may read/);
  assert.deepEqual(store.search('orders', 'hollowbrook'), []);
  assert.equal(store.search('research', 'hollowbrook').length, 1);
});

test('the server sets author and updated; the text cannot forge them', () => {
  const { store } = makeStore();
  store.writeOwn('orders', 'agents/orders/a.md', '---\ntitle: A\nauthor: human\nupdated: 1999-01-01\nsources: [ledger]\n---\n\nBody\n');
  const { data, body } = parseNote(store.read('orders', 'agents/orders/a.md'));
  assert.equal(data.author, 'orders');
  assert.notEqual(data.updated, '1999-01-01');
  assert.equal(data.title, 'A');
  assert.deepEqual(data.sources, ['ledger']);
  assert.equal(body, 'Body\n');
});

test('no direct write to shared/: writeOwn refuses, propose leaves shared/ untouched', () => {
  const { store } = makeStore();
  put(store, 'shared/hours.md', '# Hours\n\nClosed Monday\n');
  assert.throws(() => store.writeOwn('orders', 'shared/hours.md', '# Hours\n\nOpen Monday\n'), /propose_note/);
  const p = store.propose('orders', 'shared/hours.md', '# Hours\n\nOpen Monday\n', 'owner said so');
  assert.equal(fs.readFileSync(path.join(store.root, 'shared/hours.md'), 'utf8'), '# Hours\n\nClosed Monday\n');
  assert.ok(fs.existsSync(path.join(store.root, p.path)));
  assert.equal(store.listProposals().length, 1);
  assert.equal(store.listProposals()[0]?.author, 'orders');
  assert.equal(store.listProposals()[0]?.reason, 'owner said so');
  assert.throws(() => store.propose('orders', 'agents/orders/x.md', 'x', 'r'), /under shared/);
  assert.throws(() => store.propose('orders', 'proposals/pending/x.md', 'x', 'r'), /under shared/);
  assert.throws(() => store.propose('orders', 'shared/x.md', 'x', '  '), /reason is required/);
});

test('path traversal is rejected', () => {
  const { store } = makeStore();
  for (const bad of ['../outside.md', 'agents/orders/../../outside.md', '/etc/passwd', 'C:\\Windows\\x.md', 'agents\\orders\\..\\..\\x.md', '', '.history/objects/x', 'shared/.hidden.md']) {
    assert.throws(() => store.writeOwn('orders', bad, 'x'), Error, `write ${JSON.stringify(bad)}`);
    assert.throws(() => store.read('orders', bad), Error, `read ${JSON.stringify(bad)}`);
    assert.throws(() => store.propose('orders', bad, 'x', 'r'), Error, `propose ${JSON.stringify(bad)}`);
  }
  assert.equal(normalizeRel('shared/./a//b.md'), 'shared/a/b.md');
  assert.throws(() => store.read('orders', 'journal.jsonl'), /outside what orders may read/);
});

test('symlinks are refused, including ones pointing out of the folder', () => {
  const { store } = makeStore();
  const outside = tmpDir();
  fs.writeFileSync(path.join(outside, 'secret.md'), '# Secret\n\nnot for agents\n');
  fs.mkdirSync(path.join(store.root, 'agents/orders'), { recursive: true });
  fs.symlinkSync(outside, path.join(store.root, 'agents/orders/link'));
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(store.root, 'shared/secret.md'));
  assert.throws(() => store.read('orders', 'shared/secret.md'), /symbolic links/);
  assert.throws(() => store.read('orders', 'agents/orders/link/secret.md'), /symbolic links/);
  assert.throws(() => store.writeOwn('orders', 'agents/orders/link/new.md', 'x'), /symbolic links/);
  assert.equal(fs.existsSync(path.join(outside, 'new.md')), false);
  assert.deepEqual(store.list('orders').map((n) => n.path), []);
  assert.deepEqual(store.search('orders', 'secret'), []);
});

test('search is accent- and case-insensitive, all words must match', () => {
  const { store } = makeStore();
  put(store, 'shared/holiday.md', '---\ntitle: Holiday orders\n---\n\nBûche de Noël and CRÈME brûlée tarts need 72 hours.\n');
  put(store, 'shared/bread.md', '# Pain de campagne\n\nCountry loaf.\n');
  const hits = store.search('orders', 'creme brulee');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.path, 'shared/holiday.md');
  assert.match(hits[0]?.snippet ?? '', /brûlée/);
  assert.equal(store.search('orders', 'BÛCHE noel')[0]?.path, 'shared/holiday.md');
  assert.equal(store.search('orders', 'Crème Brûlée')[0]?.path, 'shared/holiday.md');
  assert.deepEqual(store.search('orders', 'creme campagne'), []);
  assert.equal(fold('Ñandú Ærø Ünïcode'), 'nandu ærø unicode');
});

test('list_notes returns titles and paths for shared/ and the own folder', () => {
  const { store } = makeStore();
  put(store, 'shared/a.md', '---\ntitle: Alpha\n---\n\ntext\n');
  put(store, 'shared/sub/b.md', '# Beta heading\n');
  put(store, 'agents/research/r.md', '# Not yours\n');
  store.writeOwn('orders', 'agents/orders/c-note.md', 'no title here\n');
  assert.deepEqual(store.list('orders'), [
    { path: 'shared/a.md', title: 'Alpha' },
    { path: 'shared/sub/b.md', title: 'Beta heading' },
    { path: 'agents/orders/c-note.md', title: 'c note' },
  ]);
  assert.deepEqual(store.list('orders', 'shared/sub'), [{ path: 'shared/sub/b.md', title: 'Beta heading' }]);
});

test('notes over 256 KB are refused', () => {
  const { store } = makeStore();
  const big = 'x'.repeat(256 * 1024 + 1);
  assert.throws(() => store.writeOwn('orders', 'agents/orders/big.md', big), /larger than/);
  assert.throws(() => store.propose('orders', 'shared/big.md', big, 'r'), /larger than/);
  assert.equal(store.listProposals().length, 0);
});
