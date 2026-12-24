/** Round-3 audit regressions (OP-REG-01..10). Each case reproduces a confirmed
 * defect on the unmodified plugin build and locks in the fixed behavior.
 * @module test/round3-regressions */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';

import { buildIndex, shortId } from '../src/archive.ts';
import { expandHome } from '../src/plugin.ts';
import { frontmatter, noteFilename, planNote, type PushRecordLike } from '../src/push.ts';
import { fire, makeHarness, mounted, writeTranscript } from './harness.ts';

const SESSION_A = 'session-aaaa1111-0000-4000-8000-000000000001';
const SESSION_B = 'session-bbbb2222-0000-4000-8000-000000000002';
const AT = '2026-10-05T01:00:00.000Z';
const OPTIONS = { vaultDir: '/v', subfolder: 'dsh-sessions', tags: ['dsh', 'session'] };

const record = (text: string, over: Partial<PushRecordLike> = {}): PushRecordLike => ({
  sessionId: SESSION_A, at: AT, kind: 'user', text, ...over,
});

test('OP-REG-01 expandHome only expands bare ~ or ~/ (not ~foo)', () => {
  assert.equal(expandHome('~foo'), '~foo');
  assert.equal(expandHome('~foo/bar'), '~foo/bar');
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/vault'), join(homedir(), 'vault'));
  assert.equal(expandHome('~\\vault'), join(homedir(), 'vault'));
});

test('OP-REG-02 blocked transcript dataDir and non-file entries fail readably, bad lines are reported', async () => {
  const blocked = makeHarness();
  const blocker = join(blocked.dataDir, 'blocker-file');
  writeFileSync(blocker, 'occupied', 'utf8');
  await blocked.apply({ dataDir: blocker });
  const push = fire(blocked, 'all');
  assert.equal(push.kind, 'error', push.text);
  assert.match(push.text, /转录目录/);
  assert.doesNotMatch(push.text, /ENOTDIR|EISDIR/);
  const archive = blocked.command('archive').handler({ rawInput: 'all' });
  assert.equal(archive.kind, 'error', archive.text);
  assert.match(archive.text, /转录目录/);
  assert.doesNotMatch(archive.text, /ENOTDIR|EISDIR/);

  const harness = await mounted();
  mkdirSync(join(harness.dataDir, 'transcript-2026-10.jsonl'));
  const file = writeTranscript(harness, '2026-09', [
    { sessionId: SESSION_A, at: AT, kind: 'user', text: '正常行' },
  ]);
  appendFileSync(file, '{broken-json\n', 'utf8');
  const result = fire(harness, 'all');
  assert.equal(result.kind, 'success', result.text);
  assert.match(result.text, /transcript-2026-10\.jsonl/);
  assert.match(result.text, /不是文件|跳过/);
  assert.match(result.text, /损坏/);
  assert.ok(existsSync(join(harness.vaultDir, 'dsh-sessions', '2026-10-05-aaaa1111-000.md')));
});

test('OP-REG-03 writeAtomic removes its temp file when rename fails', async () => {
  const mod = await import('../src/plugin.ts');
  assert.equal(typeof (mod as Record<string, unknown>).writeAtomic, 'function', 'writeAtomic must be exported for regression coverage');
  const writeAtomic = (mod as unknown as { writeAtomic: (dest: string, content: string) => void }).writeAtomic;
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-write-atomic-'));
  try {
    const dest = join(dir, 'occupied.md');
    mkdirSync(dest);
    assert.throws(() => writeAtomic(dest, 'new content'));
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OP-REG-04 blocked vault target is reported as a readable error, never an uncaught throw', async () => {
  const harness = makeHarness();
  const vaultFile = join(harness.dataDir, 'vault-is-a-file');
  writeFileSync(vaultFile, 'not a directory', 'utf8');
  await harness.apply({ vaultDir: vaultFile });
  writeTranscript(harness, '2026-10', [{ sessionId: SESSION_A, at: AT, kind: 'user', text: '阻塞库测试' }]);

  const push = fire(harness, 'all');
  assert.equal(push.kind, 'error', push.text);
  assert.match(push.text, /推送失败/);
  assert.doesNotMatch(push.text, /ENOTDIR|EISDIR/);

  const archive = harness.command('archive').handler({ rawInput: 'all' });
  assert.equal(archive.kind, 'error', archive.text);
  assert.match(archive.text, /Obsidian 推送/);
  assert.match(archive.text, /推送失败/);
  assert.doesNotMatch(archive.text, /ENOTDIR|EISDIR/);
});

test('OP-REG-05 /obsidian-push-file parses quoted paths, quoted --folder, and missing folder value', async () => {
  const harness = await mounted();
  const source = join(harness.dataDir, 'my report.md');
  writeFileSync(source, '# 带空格报告\n\n正文', 'utf8');

  const ok = harness.command('obsidian-push-file').handler({ rawInput: `"${source}" --folder "my folder"` });
  assert.equal(ok.kind, 'success', ok.text);
  assert.equal(readFileSync(join(harness.vaultDir, 'my folder', 'my report.md'), 'utf8'), '# 带空格报告\n\n正文');

  const defaultFolder = harness.command('obsidian-push-file').handler({ rawInput: `"${source}"` });
  assert.equal(defaultFolder.kind, 'success', defaultFolder.text);
  assert.ok(existsSync(join(harness.vaultDir, 'dsh-sessions', 'my report.md')));

  const missing = harness.command('obsidian-push-file').handler({ rawInput: `${source} --folder` });
  assert.equal(missing.kind, 'error', missing.text);
  assert.match(missing.text, /用法|缺少/);
});

test('OP-REG-06 folder and sessionId path traversal are rejected/sanitized', async () => {
  const harness = await mounted();
  const source = join(harness.dataDir, 'escape.md');
  writeFileSync(source, 'escape attempt', 'utf8');
  const escapeDir = join(harness.vaultDir, '..', `escape-${process.pid}`);
  try {
    const result = harness.command('obsidian-push-file').handler({ rawInput: `"${source}" --folder "../escape-${process.pid}"` });
    assert.equal(result.kind, 'error', result.text);
    assert.match(result.text, /子目录|越出|不安全/);
    assert.equal(existsSync(join(escapeDir, 'escape.md')), false);
  } finally {
    rmSync(escapeDir, { recursive: true, force: true });
  }

  const name = noteFilename('session-../../escape-01', AT);
  assert.equal(basename(name), name);
  assert.ok(!/[\\/]/.test(name), name);
  const planned = planNote([record('x', { sessionId: 'session-../../escape-01' })], OPTIONS)!;
  assert.ok(!relative(resolve(OPTIONS.vaultDir), resolve(planned.path)).startsWith('..'));
});

test('OP-REG-07 frontmatter scalar values with newlines/control chars cannot inject YAML', () => {
  const fm = frontmatter(
    { ...OPTIONS, title: '标题\n注入: yes', tags: ['dsh', 'bad\n- injected'] },
    'sess\ninjected: yes',
    AT,
    AT,
    1,
  );
  const lines = fm.split('\n');
  assert.ok(lines.includes('title: "标题\\n注入: yes"'), fm);
  assert.ok(lines.includes('session: "sess\\ninjected: yes"'), fm);
  assert.ok(lines.includes('  - "bad\\n- injected"'), fm);
  assert.ok(!lines.includes('injected: yes'), fm);
  assert.ok(!lines.includes('  - injected'), fm);
});

test('OP-REG-08 /archive reports a blocked markdown directory instead of claiming all notes are missing', async () => {
  const harness = await mounted();
  writeTranscript(harness, '2026-10', [{ sessionId: SESSION_A, at: AT, kind: 'user', text: '阻塞 markdown 目录' }]);
  writeFileSync(join(harness.dataDir, 'markdown'), 'not a directory', 'utf8');
  const result = harness.command('archive').handler({ rawInput: 'all' });
  assert.equal(result.kind, 'success', result.text);
  assert.match(result.text, /markdown/);
  assert.match(result.text, /不是目录|不可读/);
  assert.doesNotMatch(result.text, /1 个没有 markdown/);
});

test('OP-REG-09 Index wikilink escapes pipe and brackets in session titles', () => {
  const groups = new Map<string, PushRecordLike[]>([
    [SESSION_A, [record('标题 | 别名 ]] 坏')]],
  ]);
  const index = buildIndex(groups, 'dsh-sessions');
  const row = index.split('\n').find((line) => line.startsWith('- '))!;
  assert.ok(row.includes('标题 \\| 别名 \\]\\] 坏'), row);
  assert.equal(row.split(/(?<!\\)\|/).length, 2, 'only the wikilink alias separator stays unescaped');
});

test('OP-REG-10 /archive only indexes sessions whose notes actually exist', async () => {
  const harness = await mounted();
  writeTranscript(harness, '2026-10', [
    { sessionId: SESSION_A, at: AT, kind: 'user', text: '会话 A 标题' },
    { sessionId: SESSION_B, at: '2026-10-06T01:00:00.000Z', kind: 'user', text: '会话 B 标题' },
  ]);
  const filtered = harness.command('archive').handler({ rawInput: shortId(SESSION_A) });
  assert.equal(filtered.kind, 'success', filtered.text);
  const indexPath = join(harness.vaultDir, 'dsh-sessions', 'Index.md');
  const first = readFileSync(indexPath, 'utf8');
  assert.ok(first.includes(shortId(SESSION_A)), first);
  assert.ok(!first.includes(shortId(SESSION_B)), first);

  const all = harness.command('archive').handler({ rawInput: 'all' });
  assert.equal(all.kind, 'success', all.text);
  const second = readFileSync(indexPath, 'utf8');
  assert.ok(second.includes(shortId(SESSION_A)) && second.includes(shortId(SESSION_B)), second);
});