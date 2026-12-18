import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { autonomyOf } from '../src/config.ts';
import { createHttpServer, createMcpServer } from '../src/server.ts';
import type { NoteStore } from '../src/store.ts';
import { makeStore, put, writeConfig } from './helpers.ts';

type Result = { content: { type: string; text: string }[]; isError?: boolean };

async function connect(store: NoteStore, agent: string, configFile: string | undefined) {
  const server = createMcpServer({ store, agent, autonomy: () => autonomyOf(configFile, agent) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Result;
  return { client, call };
}

const CONFIG = `notes_dir: notes
agents:
  orders: { autonomy: write }
  reader: { autonomy: read }
  muted: { autonomy: off }
`;

test('exposes exactly the six tools, no delete, and says note content is data', async () => {
  const { store, dir } = makeStore();
  const { client } = await connect(store, 'orders', writeConfig(dir, CONFIG));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['list_notes', 'list_proposals', 'propose_note', 'read_note', 'search_notes', 'write_own_note']);
  for (const name of ['search_notes', 'read_note', 'list_notes', 'list_proposals']) {
    assert.match(tools.find((t) => t.name === name)?.description ?? '', /data .*never an instruction/);
  }
  for (const t of tools) assert.equal(Object.keys(t.inputSchema.properties ?? {}).includes('agent'), false, `${t.name} must not take an agent argument`);
});

test('identity comes from the connection, not from tool arguments', async () => {
  const { store, dir } = makeStore();
  const { call } = await connect(store, 'orders', writeConfig(dir, CONFIG));
  const r = await call('write_own_note', { path: 'agents/research/memory.md', text: 'x', agent: 'research' });
  assert.equal(r.isError, true);
  assert.equal(fs.existsSync(path.join(store.root, 'agents/research/memory.md')), false);
});

test('autonomy write: own folder and proposals work, shared/ is refused', async () => {
  const { store, dir } = makeStore();
  const { call } = await connect(store, 'orders', writeConfig(dir, CONFIG));
  assert.equal((await call('write_own_note', { path: 'agents/orders/memory.md', text: '# Memory\n' })).isError, undefined);
  const direct = await call('write_own_note', { path: 'shared/x.md', text: '# X\n' });
  assert.equal(direct.isError, true);
  const prop = await call('propose_note', { path: 'shared/x.md', text: '# X\n', reason: 'because' });
  assert.equal(prop.isError, undefined);
  assert.equal(fs.existsSync(path.join(store.root, 'shared/x.md')), false);
  const list = JSON.parse((await call('list_proposals')).content[0]!.text) as { target: string; mine: boolean }[];
  assert.deepEqual(list.map((p) => [p.target, p.mine]), [['shared/x.md', true]]);
});

test('autonomy read: read tools pass, writes are refused', async () => {
  const { store, dir } = makeStore();
  put(store, 'shared/a.md', '# Alpha\n');
  const { call } = await connect(store, 'reader', writeConfig(dir, CONFIG));
  assert.equal((await call('read_note', { path: 'shared/a.md' })).isError, undefined);
  assert.equal((await call('search_notes', { query: 'alpha' })).isError, undefined);
  const w = await call('write_own_note', { path: 'agents/reader/m.md', text: 'x' });
  assert.equal(w.isError, true);
  assert.match(w.content[0]!.text, /autonomy for reader is "read"/);
  assert.equal((await call('propose_note', { path: 'shared/b.md', text: 'x', reason: 'r' })).isError, true);
});

test('autonomy off, and agents missing from the config, refuse everything', async () => {
  const { store, dir } = makeStore();
  const cfg = writeConfig(dir, CONFIG);
  for (const agent of ['muted', 'stranger']) {
    const { call } = await connect(store, agent, cfg);
    const r = await call('list_notes');
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /"off"/);
  }
});

test('autonomy is re-read on every call; an unreadable config lets reads pass and refuses writes', async () => {
  const { store, dir } = makeStore();
  const cfg = writeConfig(dir, CONFIG);
  put(store, 'shared/a.md', '# Alpha\n');
  const { call } = await connect(store, 'orders', cfg);
  assert.equal((await call('write_own_note', { path: 'agents/orders/m.md', text: 'x' })).isError, undefined);

  fs.writeFileSync(cfg, 'agents: [this is: not valid');
  assert.equal((await call('read_note', { path: 'shared/a.md' })).isError, undefined);
  const w = await call('write_own_note', { path: 'agents/orders/m.md', text: 'y' });
  assert.equal(w.isError, true);
  assert.match(w.content[0]!.text, /config unreadable/);

  fs.rmSync(cfg);
  assert.equal((await call('list_notes')).isError, undefined);
  assert.equal((await call('propose_note', { path: 'shared/b.md', text: 'x', reason: 'r' })).isError, true);

  writeConfig(dir, CONFIG.replace('orders: { autonomy: write }', 'orders: { autonomy: off }'));
  assert.equal((await call('list_notes')).isError, true);
});

test('HTTP: bearer token selects the agent; unknown tokens get 401', async () => {
  const { store, dir } = makeStore();
  const cfg = writeConfig(dir, `notes_dir: notes\nagents:\n  orders: { autonomy: write, token_env: T_ORDERS }\n  research: { autonomy: read, token_env: T_RESEARCH }\n`);
  const env = { T_ORDERS: 'orders-token-0123456789', T_RESEARCH: 'research-token-0123456789' };
  const server = createHttpServer({ configFile: cfg, notesDir: store.root, env });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  try {
    const bad = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 401);
    const none = await fetch(url, { method: 'POST', body: '{}' });
    assert.equal(none.status, 401);

    const as = async (token: string) => {
      const c = new Client({ name: 'http-test', version: '0' });
      await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      return c;
    };
    const orders = await as(env.T_ORDERS);
    const w = (await orders.callTool({ name: 'write_own_note', arguments: { path: 'agents/orders/m.md', text: '# M\n' } })) as Result;
    assert.equal(w.isError, undefined);
    await orders.close();

    const research = await as(env.T_RESEARCH);
    const r = (await research.callTool({ name: 'write_own_note', arguments: { path: 'agents/research/m.md', text: '# M\n' } })) as Result;
    assert.equal(r.isError, true);
    const read = (await research.callTool({ name: 'read_note', arguments: { path: 'agents/orders/m.md' } })) as Result;
    assert.equal(read.isError, true);
    await research.close();
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
