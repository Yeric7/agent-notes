import YAML from 'yaml';

export interface ParsedNote {
  data: Record<string, unknown>;
  body: string;
}

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Split a Markdown document into YAML frontmatter and body. Bad YAML is treated as no frontmatter. */
export function parseNote(text: string): ParsedNote {
  const m = FENCE.exec(text);
  if (!m) return { data: {}, body: text };
  let data: unknown;
  try {
    data = YAML.parse(m[1] ?? '');
  } catch {
    return { data: {}, body: text };
  }
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  return { data: obj, body: text.slice(m[0].length).replace(/^\r?\n/, '') };
}

export function serializeNote(data: Record<string, unknown>, body: string): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) clean[k] = v;
  const yaml = YAML.stringify(clean, { lineWidth: 0 });
  const b = body.endsWith('\n') ? body : body + '\n';
  return `---\n${yaml}---\n\n${b}`;
}

export function titleFrom(data: Record<string, unknown>, body: string, rel: string): string {
  if (typeof data.title === 'string' && data.title.trim()) return data.title.trim();
  const h = /^#\s+(.+)$/m.exec(body);
  if (h?.[1]) return h[1].trim();
  const base = rel.split('/').pop() ?? rel;
  return base.replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
}

export function sourcesFrom(data: Record<string, unknown>): string[] | undefined {
  const s = data.sources;
  if (typeof s === 'string' && s.trim()) return [s.trim()];
  if (Array.isArray(s)) {
    const list = s.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
    return list.length ? list : undefined;
  }
  return undefined;
}

/**
 * Build the stored form of a note: the caller's text with frontmatter normalised.
 * `author` and `updated` are always set by the server, never trusted from the text.
 */
export function buildNote(text: string, rel: string, author: string, updated: string): string {
  const { data, body } = parseNote(text);
  const { title: _t, updated: _u, author: _a, sources: _s, ...rest } = data;
  const fm: Record<string, unknown> = {
    title: titleFrom(data, body, rel),
    updated,
    author,
    sources: sourcesFrom(data),
    ...rest,
  };
  return serializeNote(fm, body);
}
