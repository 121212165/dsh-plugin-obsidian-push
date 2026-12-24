import { createHash } from 'node:crypto';

/** Pure push planning: turn transcript sidecar lines into Obsidian-ready notes.
 * Frontmatter first (Obsidian parses it for search/properties), filename
 * sortable, dedupe by content hash so repeated pushes are idempotent. */

export interface PushRecordLike {
  sessionId: string;
  at: string;
  kind: 'user' | 'assistant' | 'tool' | 'system';
  turn?: number;
  who?: string;
  text: string;
}

export interface PushOptions {
  vaultDir: string; // already expanded
  subfolder: string;
  tags: string[];
  title?: string;
}

export interface PlannedNote {
  path: string;
  content: string;
  hash: string;
  sessionId: string;
  day: string;
}

function quoteYaml(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

/** Plain YAML scalars for safe tokens; anything else is quoted and escaped so
 * newlines/colons in a session id or tag cannot inject frontmatter lines. */
export function yamlScalar(value: string): string {
  return /^[A-Za-z0-9._:+-]+$/.test(value) ? value : quoteYaml(value);
}

export function frontmatter(options: PushOptions, sessionId: string, firstAt: string, lastAt: string, entries: number): string {
  const lines = ['---', `title: ${quoteYaml(options.title ?? `Session ${sessionId.slice(0, 8)}`)}`, `date: ${firstAt.slice(0, 10)}`, `session: ${yamlScalar(sessionId)}`, `entries: ${entries}`, `first: ${yamlScalar(firstAt)}`, `last: ${yamlScalar(lastAt)}`, 'tags:'];
  for (const tag of options.tags) lines.push(`  - ${yamlScalar(tag)}`);
  lines.push('---');
  return lines.join('\n');
}

/** Sortable, collision-free: day + short session id. The harness prefixes
 * every id with 'session-' — strip it and keep 12 chars of the uuid part,
 * matching html-report (8 chars of uuid collided same-day). Characters that
 * could break out of a filename (slashes, separators, NUL) are neutralized. */
export function shortSessionId(sessionId: string): string {
  const raw = sessionId.replace(/^session-/, '').slice(0, 12).replace(/[^A-Za-z0-9._-]/g, '_');
  return raw || 'session';
}

export function noteFilename(sessionId: string, firstAt: string): string {
  return `${firstAt.slice(0, 10)}-${shortSessionId(sessionId)}.md`;
}

export function compareAt(a: { at: string }, b: { at: string }): number {
  return a.at < b.at ? -1 : a.at > b.at ? 1 : 0;
}

export function planNote(records: PushRecordLike[], options: PushOptions): PlannedNote | null {
  if (!records.length) return null;
  const sorted = [...records].sort(compareAt);
  const sessionId = sorted[0]!.sessionId;
  const firstAt = sorted[0]!.at;
  const lastAt = sorted[sorted.length - 1]!.at;
  const body = sorted
    .map((record) => {
      if (record.kind === 'user') return `## 👤 用户\n\n${record.text}`;
      if (record.kind === 'assistant') return `## 🤖 助手${record.who ? ` · ${record.who}` : ''}\n\n${record.text}`;
      if (record.kind === 'tool') return `- 🔧 \`${record.who ?? 'tool'}\`${record.text ? ` — ${record.text.slice(0, 200).replace(/\n/g, ' ')}` : ''}`;
      return `> ℹ️ ${record.text}`;
    })
    .join('\n\n');
  const content = `${frontmatter(options, sessionId, firstAt, lastAt, sorted.length)}\n\n${body}\n`;
  return {
    path: joinVault(options.vaultDir, options.subfolder, noteFilename(sessionId, firstAt)),
    content,
    hash: createHash('sha256').update(content).digest('hex').slice(0, 16),
    sessionId,
    day: firstAt.slice(0, 10),
  };
}

function joinVault(vaultDir: string, subfolder: string, filename: string): string {
  return [vaultDir.replace(/[\\/]+$/, ''), subfolder.replace(/^[\\/]+|[\\/]+$/g, ''), filename].filter(Boolean).join('/');
}

/** Idempotence: skip when the existing note is byte-identical, overwrite when it
 * differs (a re-push after more lines landed should win), report both. */
export type PushDecision = { action: 'write' | 'skip'; reason: string };

export function decide(existingContent: string | null, planned: PlannedNote): PushDecision {
  if (existingContent === null) return { action: 'write', reason: 'new' };
  if (createHash('sha256').update(existingContent).digest('hex').slice(0, 16) === planned.hash) {
    return { action: 'skip', reason: 'identical' };
  }
  return { action: 'write', reason: 'updated' };
}

/** Single-file push decision (used by /obsidian-push-file): the file goes in
 * verbatim — no frontmatter, no hash rewriting — so the idempotence check is a
 * plain content comparison. */
export function decideFile(existingContent: string | null, content: string): { action: 'skip' | 'write'; reason: string } {
  if (existingContent !== null && existingContent === content) return { action: 'skip', reason: '内容未变' };
  return { action: 'write', reason: existingContent === null ? '新建' : '内容有变化，覆盖' };
}
