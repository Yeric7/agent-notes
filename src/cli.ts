import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { type Config, loadConfig, validAgentName } from './config.ts';
import { approve, inGitRepo, isStale, proposalDiff, reject } from './review.ts';
import { createHttpServer, serveStdio } from './server.ts';
import { NoteStore } from './store.ts';

const HELP = `agent-notes: shared Markdown memory for AI agents, with human approval

Usage:
  agent-notes init [dir]                     create notes/ layout and agent-notes.yaml, git init
  agent-notes serve --agent <name>           MCP server on stdio for one agent
  agent-notes serve --http [--port 3333]     MCP server over HTTP, agents identified by bearer token
  agent-notes review                         walk through pending proposals: approve / reject / edit
  agent-notes approve <id> [--force]         approve one proposal (moves it into shared/, git commit)
  agent-notes reject <id> [--note <text>]    reject one proposal
  agent-notes journal [--limit 20]           show recent journaled writes
  agent-notes undo <journal-id> [--force]    restore the version a journaled write replaced

Common options:
  --config <file>   config file (default: $AGENT_NOTES_CONFIG or ./agent-notes.yaml)
  --notes <dir>     notes folder (overrides notes_dir from the config)

Undo an approval with git: git revert <commit>.
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string' },
    notes: { type: 'string' },
    agent: { type: 'string' },
    http: { type: 'boolean' },
    port: { type: 'string' },
    host: { type: 'string' },
    force: { type: 'boolean' },
    note: { type: 'string' },
    limit: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string): string => (color ? `\x1b[${code}m${s}\x1b[0m` : s);

function configPath(): string {
  return path.resolve(opt.config ?? process.env.AGENT_NOTES_CONFIG ?? 'agent-notes.yaml');
}

function tryConfig(): Config | undefined {
  try {
    return loadConfig(configPath());
  } catch {
    return undefined;
  }
}

function notesDir(cfg = tryConfig()): string {
  if (opt.notes) return path.resolve(opt.notes);
  if (cfg) return cfg.notesDir;
  throw new Error(`cannot read ${configPath()}; pass --config or --notes`);
}

function openStore(): { store: NoteStore; cfg?: Config } {
  const cfg = tryConfig();
  const dir = notesDir(cfg);
  if (!fs.existsSync(dir)) throw new Error(`notes folder ${dir} does not exist (run agent-notes init)`);
  return { store: new NoteStore(dir), cfg };
}

function emailFor(cfg: Config | undefined, agent: string): string | undefined {
  return cfg?.agents[agent]?.email;
}

function report(o: { status: string; committed: boolean; proposal: { target: string; id: string } }, root: string): void {
  console.log(`${o.status}: ${o.proposal.id} -> ${o.proposal.target}`);
  if (o.committed) console.log(`committed: ${execFileSync('git', ['log', '-1', '--format=%h %s'], { cwd: root, encoding: 'utf8' }).trim()}`);
  else console.log('not committed: the notes folder is not in a git repository');
}

function printDiff(d: string): void {
  for (const line of d.split('\n').filter((l) => !l.startsWith('====') && !l.startsWith('Index:'))) {
    if (line.startsWith('+') && !line.startsWith('+++')) console.log(paint('32', line));
    else if (line.startsWith('-') && !line.startsWith('---')) console.log(paint('31', line));
    else if (line.startsWith('@@')) console.log(paint('36', line));
    else console.log(line);
  }
}

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

function editInEditor(text: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notes-'));
  const file = path.join(tmp, 'proposal.md');
  fs.writeFileSync(file, text);
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const r = spawnSync(editor, [file], { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`editor exited with status ${r.status}`);
  const out = fs.readFileSync(file, 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  return out;
}

async function review(): Promise<void> {
  const { store, cfg } = openStore();
  const pending = store.listProposals();
  if (pending.length === 0) return console.log('No pending proposals.');
  for (const p of pending) {
    console.log('\n' + paint('1', `Proposal ${p.id}`));
    console.log(`  author: ${p.author}\n  target: ${p.target}\n  reason: ${p.reason}\n  created: ${p.created}`);
    if (isStale(store, p)) console.log(paint('33', '  warning: the shared note changed since this was proposed'));
    let body = p.body;
    printDiff(proposalDiff(store, p, body));
    for (;;) {
      const a = (await ask('[a]pprove, [r]eject, [e]dit, [s]kip, [q]uit? ')).toLowerCase();
      if (a === 'q') return;
      if (a === 's' || a === '') break;
      if (a === 'e') {
        body = editInEditor(body);
        printDiff(proposalDiff(store, p, body));
        continue;
      }
      if (a === 'a') {
        report(approve(store, p.id, { editedBody: body, force: true, agentEmail: emailFor(cfg, p.author) }), store.root);
        break;
      }
      if (a === 'r') {
        const note = await ask('Optional note for the record: ');
        report(reject(store, p.id, { note }), store.root);
        break;
      }
    }
  }
}

function initFolder(dir: string): void {
  const base = path.resolve(dir);
  const notes = path.join(base, 'notes');
  const store = new NoteStore(notes);
  store.ensureLayout();
  for (const d of ['shared', 'agents', 'proposals/pending', 'proposals/done']) {
    const keep = path.join(notes, d, '.gitkeep');
    if (!fs.existsSync(keep)) fs.writeFileSync(keep, '');
  }
  const gi = path.join(notes, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '# local undo log and object store; history of shared/ lives in git\njournal.jsonl\n.history/\n');
  const cfgFile = path.join(base, 'agent-notes.yaml');
  if (!fs.existsSync(cfgFile)) {
    fs.writeFileSync(
      cfgFile,
      `# Autonomy per agent: off (refuse everything), read (read tools only), write (own folder + proposals)\nnotes_dir: notes\nagents:\n  example-agent:\n    autonomy: read\n    token_env: AGENT_NOTES_TOKEN_EXAMPLE\n`,
    );
  }
  if (!inGitRepo(notes)) execFileSync('git', ['init', '--quiet'], { cwd: notes });
  console.log(`initialised ${notes}\nconfig: ${cfgFile}`);
}

async function main(): Promise<void> {
  const cmd = positionals[0];
  if (opt.help || !cmd || cmd === 'help') return void console.log(HELP);
  switch (cmd) {
    case 'init':
      return initFolder(positionals[1] ?? '.');
    case 'serve': {
      const cfgFile = configPath();
      if (opt.http) {
        const port = Number(opt.port ?? 3333);
        const host = opt.host ?? '127.0.0.1';
        const server = createHttpServer({ configFile: cfgFile, notesDir: opt.notes ? path.resolve(opt.notes) : undefined });
        server.listen(port, host, () => console.error(`agent-notes: MCP over HTTP at http://${host}:${port}/mcp`));
        return;
      }
      const agent = opt.agent ?? process.env.AGENT_NOTES_AGENT;
      if (!validAgentName(agent)) throw new Error('serve needs --agent <name> or AGENT_NOTES_AGENT (lowercase letters, digits, - and _)');
      return serveStdio({ configFile: cfgFile, notesDir: notesDir(), agent });
    }
    case 'review':
      return review();
    case 'approve':
    case 'reject': {
      const id = positionals[1];
      if (!id) throw new Error(`usage: agent-notes ${cmd} <proposal-id>`);
      const { store, cfg } = openStore();
      if (cmd === 'approve') {
        const p = store.getProposal(id);
        report(approve(store, id, { force: opt.force, agentEmail: emailFor(cfg, p.author) }), store.root);
      } else report(reject(store, id, { note: opt.note }), store.root);
      return;
    }
    case 'journal': {
      const { store } = openStore();
      const limit = Number(opt.limit ?? 20);
      for (const e of store.journal.entries().slice(-limit)) {
        console.log(`${e.id}  ${e.time}  ${e.agent.padEnd(12)} ${e.tool.padEnd(15)} ${e.path}`);
      }
      return;
    }
    case 'undo': {
      const id = positionals[1];
      if (!id) throw new Error('usage: agent-notes undo <journal-id>');
      const { store } = openStore();
      const e = store.journal.undo(id, { force: opt.force });
      console.log(`restored ${e.path} (undo entry ${e.id})`);
      return;
    }
    default:
      throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

main().catch((err: unknown) => {
  console.error(`agent-notes: ${(err as Error).message}`);
  process.exit(1);
});
