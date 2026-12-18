// One full cycle against a throwaway copy of examples/demo-notes:
//   1. the orders agent writes its own memory
//   2. it proposes a shared fact (a direct write to shared/ is refused)
//   3. a human approves the proposal (one git commit, agent as co-author)
//   4. the research agent finds the fact, with an accent-free query
// Run: npm run demo   (add -- --keep to keep the temporary folder)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const cli = path.join(repo, 'src', 'cli.ts');
const keep = process.argv.includes('--keep');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notes-demo-'));
fs.cpSync(path.join(here, 'demo-notes'), work, { recursive: true });
const config = path.join(work, 'agent-notes.yaml');
const notes = path.join(work, 'notes');

// A git repo for the notes, with a fictional reviewer identity scoped to this demo only.
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Demo Reviewer',
  GIT_AUTHOR_EMAIL: 'reviewer@example.invalid',
  GIT_COMMITTER_NAME: 'Demo Reviewer',
  GIT_COMMITTER_EMAIL: 'reviewer@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
};
const git = (...args: string[]): string => execFileSync('git', args, { cwd: notes, env: gitEnv, encoding: 'utf8' });
git('init', '--quiet', '--initial-branch=main');
git('add', '-A');
git('commit', '--quiet', '-m', 'demo: initial notes');

const step = (n: number, title: string): void => console.log(`\n== ${n}. ${title}`);

async function connect(agent: string): Promise<Client> {
  const client = new Client({ name: `demo-${agent}`, version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli, 'serve', '--config', config, '--agent', agent], stderr: 'inherit' }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text ?? '').join('\n'), isError: Boolean(r.isError) };
}

function show(label: string, r: { text: string; isError: boolean }): void {
  console.log(`${label}${r.isError ? ' [refused]' : ''}:\n${r.text.replace(/^/gm, '    ')}`);
}

try {
  const orders = await connect('orders');

  step(1, 'orders writes its own memory');
  show(
    'write_own_note agents/orders/memory.md',
    await call(orders, 'write_own_note', {
      path: 'agents/orders/memory.md',
      text: [
        '# Orders agent memory',
        '',
        "- Regular Friday order from the Juniper Street café: 12 pains de campagne.",
        "- 2026-12-17: customer Ines Calloway asked for a bûche de Noël on 3 days' notice; Tobias confirmed 72 hours is the minimum.",
        '',
      ].join('\n'),
    }),
  );

  step(2, 'orders tries to write shared/ directly, then proposes instead');
  show(
    'write_own_note shared/policies/holiday-orders.md',
    await call(orders, 'write_own_note', { path: 'shared/policies/holiday-orders.md', text: '# Holiday orders\n' }),
  );
  show('write_own_note ../escape.md', await call(orders, 'write_own_note', { path: '../escape.md', text: 'x' }));
  const proposed = await call(orders, 'propose_note', {
    path: 'shared/policies/holiday-orders.md',
    text: [
      '---',
      'title: Holiday orders',
      'sources:',
      '  - orders agent memory, 2026-12-17',
      '---',
      '',
      '# Holiday orders',
      '',
      "- Bûche de Noël and crème brûlée tarts need at least 72 hours' notice.",
      '- Last day for holiday pre-orders: 21 December.',
      '',
    ].join('\n'),
    reason: 'Head baker confirmed the 72-hour minimum to a customer on 2026-12-17; agents keep quoting 48 hours.',
  });
  show('propose_note', proposed);
  const id = (JSON.parse(proposed.text) as { proposal: string }).proposal;
  console.log(`shared/policies/holiday-orders.md exists before approval: ${fs.existsSync(path.join(notes, 'shared/policies/holiday-orders.md'))}`);
  await orders.close();

  step(3, 'a human approves (agent-notes approve; interactive: agent-notes review)');
  console.log(execFileSync(process.execPath, [cli, 'approve', id, '--config', config], { env: gitEnv, encoding: 'utf8' }).trimEnd());
  console.log(git('log', '-1', '--format=%n    %an <%ae>%n%n%w(0,4,4)%B').trimEnd());

  step(4, 'research finds the approved fact');
  const research = await connect('research');
  show('search_notes "buche de noel"', await call(research, 'search_notes', { query: 'buche de noel' }));
  show('read_note shared/policies/holiday-orders.md', await call(research, 'read_note', { path: 'shared/policies/holiday-orders.md' }));
  show('read_note agents/orders/memory.md (another agent\'s workspace)', await call(research, 'read_note', { path: 'agents/orders/memory.md' }));
  await research.close();

  console.log(`\nJournal (${path.join(notes, 'journal.jsonl')}):`);
  console.log(execFileSync(process.execPath, [cli, 'journal', '--config', config], { encoding: 'utf8' }).replace(/^/gm, '    ').trimEnd());
  console.log('\nDemo finished.');
} finally {
  if (keep) console.log(`kept: ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
}
