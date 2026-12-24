/** Pure helpers behind `/archive` — the three-step chain 归档检查 → 推送 → 检索面.
 *
 * obsidian-push is the chain owner because it is the only one of the three that
 * both reads transcripts and writes notes. The other two plugins are reached
 * through their on-disk contracts (mirrored here, never imported):
 *   - dsh-plugin-transcript flushes each disposed session to
 *     `<dataDir>/markdown/<short12>.md`, where short12 drops the `session-`
 *     prefix and takes 12 characters;
 *   - dsh-plugin-transcript-search rebuilds its index from the same JSONL on
 *     every query, so there is no index file to "refresh" — /archive says so
 *     instead of pretending to do a step that does not exist.
 */
import { compareAt, noteFilename } from './push.js';
export function shortId(sessionId, width = 12) {
    return sessionId.replace(/^session-/, '').slice(0, width);
}
/** Accept the full id, any prefix of it, or the markdown stem — the old
 * `startsWith(argument)` over full ids made a pasted short id match nothing. */
export function sessionMatches(sessionId, argument) {
    if (!argument || argument === 'all')
        return true;
    if (sessionId === argument || sessionId.startsWith(argument))
        return true;
    const short = shortId(sessionId);
    return short === argument || short.startsWith(argument) || argument.startsWith(short);
}
export function checkArchive(bySession, markdownFiles, limit = 8) {
    const missing = [];
    let lines = 0;
    for (const [sessionId, count] of bySession) {
        lines += count;
        if (!markdownFiles.has(`${shortId(sessionId)}.md`))
            missing.push(sessionId);
    }
    return { sessions: bySession.size, lines, missing: missing.slice(0, limit), truncated: missing.length > limit, };
}
const MARKS = { ok: '✓', warn: '△', bad: '⚠' };
export function renderSteps(name, steps) {
    const lines = [`${name}:`];
    steps.forEach((step, index) => {
        lines.push(`  ${'①②③④⑤'[index] ?? '·'} ${MARKS[step.mark]} ${step.title} — ${step.detail}`);
        if (step.next)
            lines.push(`     ↳ ${step.next}`);
    });
    return lines.join('\n');
}
/** One glance: is anything stuck anywhere in the chain? */
export function archiveVerdict(check, written, skipped) {
    if (check.sessions === 0)
        return '链上没有任何数据：dsh-plugin-transcript 还没归档过会话。';
    if (check.missing.length)
        return `有 ${check.missing.length}${check.truncated ? '+' : ''} 个会话没落 markdown——去补，别急着推送。`;
    if (written)
        return `本轮新推 ${written} 篇笔记${skipped ? `（${skipped} 篇内容未变，跳过）` : ''}，链是通的。`;
    return '推送面干净：所有笔记都已与转录一致。';
}
/** The session's display title for the MOC: first user message, whitespace
 * collapsed, capped at 40 chars — the same cap deriveTitle uses upstream. */
export function sessionTitle(lines, max = 40) {
    const sorted = [...lines].sort(compareAt);
    const firstUser = sorted.find((line) => line.kind === 'user' && line.text.trim());
    const text = (firstUser?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text)
        return '（无标题）';
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
/** One row per session for the MOC, newest first. The file name must come from
 * push.ts's own noteFilename — a hand-rolled copy here is how the index starts
 * pointing at notes that were never written. */
export function indexRows(groups) {
    return [...groups.entries()]
        .map(([sessionId, lines]) => {
        const sorted = [...lines].sort(compareAt);
        const firstAt = sorted[0]?.at ?? '';
        return {
            date: firstAt.slice(0, 10),
            title: sessionTitle(sorted),
            short: shortId(sessionId),
            file: noteFilename(sessionId, firstAt),
        };
    })
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.short < b.short ? 1 : a.short > b.short ? -1 : 0));
}
function escapeWikilinkAlias(text) {
    return text.replace(/\\/g, '\\\\').replace(/[\[\]|]/g, '\\$&');
}
/** The MOC body written to `<vault>/<subfolder>/Index.md` after a push. */
export function buildIndex(groups, subfolder) {
    const rows = indexRows(groups);
    const lines = rows.map((row) => `- ${row.date} · [[${subfolder}/${row.file.replace(/\.md$/, '')}|${escapeWikilinkAlias(row.title)}]] · ${row.short}`);
    return [`# 会话索引（MOC）`, '', `${rows.length} 个会话，/archive 自动生成，勿手改。`, '', ...lines, ''].join('\n');
}
//# sourceMappingURL=archive.js.map