import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export type Autonomy = 'off' | 'read' | 'write';
const LEVELS: readonly Autonomy[] = ['off', 'read', 'write'];

export interface AgentConfig {
  autonomy: Autonomy;
  /** Name of an environment variable holding this agent's bearer token (HTTP mode). */
  tokenEnv?: string;
  /** Email used in the Co-authored-by trailer of approval commits. */
  email?: string;
}

export interface Config {
  file: string;
  notesDir: string;
  agents: Record<string, AgentConfig>;
}

export const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function validAgentName(name: unknown): name is string {
  return typeof name === 'string' && AGENT_NAME.test(name);
}

/** Load and validate `agent-notes.yaml`. Throws on any problem; callers decide how to degrade. */
export function loadConfig(file: string): Config {
  const abs = path.resolve(file);
  const raw: unknown = YAML.parse(fs.readFileSync(abs, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error(`${abs}: config is not a YAML mapping`);
  const obj = raw as Record<string, unknown>;
  const notesDir = path.resolve(path.dirname(abs), typeof obj.notes_dir === 'string' ? obj.notes_dir : 'notes');
  const agents: Record<string, AgentConfig> = {};
  const rawAgents = obj.agents ?? {};
  if (typeof rawAgents !== 'object' || Array.isArray(rawAgents)) throw new Error(`${abs}: "agents" must be a mapping`);
  for (const [name, value] of Object.entries(rawAgents as Record<string, unknown>)) {
    if (!validAgentName(name)) throw new Error(`${abs}: invalid agent name "${name}"`);
    const v = (value ?? {}) as Record<string, unknown>;
    const autonomy = v.autonomy ?? 'read';
    if (!LEVELS.includes(autonomy as Autonomy)) throw new Error(`${abs}: agent "${name}" has unknown autonomy "${String(autonomy)}"`);
    agents[name] = {
      autonomy: autonomy as Autonomy,
      tokenEnv: typeof v.token_env === 'string' ? v.token_env : undefined,
      email: typeof v.email === 'string' ? v.email : undefined,
    };
  }
  return { file: abs, notesDir, agents };
}

export interface Decision {
  level: Autonomy;
  reason?: string;
}

/**
 * The autonomy check run on every tool call. The config is re-read each time so a human can
 * lower an agent's level without restarting anything. If the config cannot be read, reads
 * pass and writes are refused. An agent missing from a readable config gets `off`.
 */
export function autonomyOf(configFile: string | undefined, agent: string): Decision {
  if (!configFile) return { level: 'read', reason: 'no config file given; writes are refused' };
  let cfg: Config;
  try {
    cfg = loadConfig(configFile);
  } catch (err) {
    return { level: 'read', reason: `config unreadable (${(err as Error).message}); writes are refused` };
  }
  const a = cfg.agents[agent];
  if (!a) return { level: 'off', reason: `agent "${agent}" is not listed in ${cfg.file}` };
  return { level: a.autonomy };
}
