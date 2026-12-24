import Schema from '@deepseek-ai/schemastery';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseJsonl } from './transcript/line.js';
import { planNote, decide, decideFile } from './push.js';
import { archiveVerdict, buildIndex, checkArchive, renderSteps, sessionMatches, shortId } from './archive.js';
import { parseVaultRegistry, pickVault, registryPaths } from './vault.js';
export const name = 'obsidian-push';
export const inject = ['commands'];
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    vaultDir: Schema.string().required(),
    subfolder: Schema.string().default('dsh-sessions'),
    tags: Schema.array(Schema.string()).default(['dsh', 'session']),
    dataDir: Schema.string(),
});
export function expandHome(dir) {
    if (dir === '~')
        return homedir();
    if (dir.startsWith('~/') || dir.startsWith('~\\'))
        return join(homedir(), dir.slice(2));
    return dir;
}
function formatError(error) {
    if (error && typeof error === 'object') {
        const err = error;
        const where = err.path ? `（${err.path}）` : '';
        const map = {
            ENOTDIR: '路径被文件占用，无法创建或进入目录',
            EISDIR: '目标路径是目录，无法按文件读写',
            EACCES: '没有权限访问',
            EPERM: '操作被系统拒绝',
            ENOENT: '路径不存在',
            EROFS: '文件系统只读',
        };
        if (err.code && map[err.code])
            return `${map[err.code]}${where}`;
        if (err instanceof Error)
            return err.message;
    }
    return String(error);
}
/** Reject absolute paths and `..` segments from command/config-supplied folders. */
function isUnsafeRelativePath(value) {
    if (!value || value.includes('\0'))
        return true;
    if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value))
        return true;
    return value.split(/[\\/]+/).some((part) => part === '..');
}
function readAllLines(dataDir) {
    const result = { records: [], skipped: 0, warnings: [] };
    let info;
    try {
        info = statSync(dataDir);
    }
    catch (error) {
        if (error?.code === 'ENOENT')
            return result;
        throw new Error(`读取转录目录失败（${dataDir}）：${formatError(error)}`);
    }
    if (!info.isDirectory())
        throw new Error(`转录目录不可用（${dataDir}）：不是目录`);
    let names;
    try {
        names = readdirSync(dataDir);
    }
    catch (error) {
        throw new Error(`读取转录目录失败（${dataDir}）：${formatError(error)}`);
    }
    for (const name of names) {
        if (!/^transcript-(\d{4})-(\d{2})\.jsonl$/.test(name))
            continue;
        const file = join(dataDir, name);
        try {
            const entry = statSync(file);
            if (!entry.isFile()) {
                result.warnings.push(`${name} 不是文件，已跳过`);
                continue;
            }
            const parsed = parseJsonl(readFileSync(file, 'utf8'));
            result.records.push(...parsed.records);
            result.skipped += parsed.skipped;
            if (parsed.skipped)
                result.warnings.push(`${name} 中 ${parsed.skipped} 行损坏已跳过`);
        }
        catch (error) {
            result.warnings.push(`${name} 读取失败（${formatError(error)}）`);
        }
    }
    return result;
}
function groupBySession(records) {
    const groups = new Map();
    for (const record of records) {
        let group = groups.get(record.sessionId);
        if (!group)
            groups.set(record.sessionId, (group = []));
        group.push(record);
    }
    return groups;
}
/** The push half, shared by /obsidian-push and /archive. */
function pushSessions(groups, argument, options) {
    const targets = [...groups.keys()].filter((id) => sessionMatches(id, argument));
    if (!targets.length)
        return { written: 0, skipped: 0, details: [], targets: 0 };
    if (isUnsafeRelativePath(options.subfolder)) {
        throw new Error(`子目录不安全（不能是绝对路径或包含 ..）：${options.subfolder}`);
    }
    const targetDir = join(options.vaultDir, options.subfolder);
    mkdirSync(targetDir, { recursive: true });
    let written = 0;
    let skipped = 0;
    const details = [];
    for (const sessionId of targets) {
        const planned = planNote(groups.get(sessionId), options);
        if (!planned)
            continue;
        const file = planned.path;
        let existing = null;
        if (existsSync(file)) {
            if (!statSync(file).isFile())
                throw new Error(`目标笔记路径不是文件：${file}`);
            existing = readFileSync(file, 'utf8');
        }
        const decision = decide(existing, planned);
        if (decision.action === 'skip') {
            skipped++;
            continue;
        }
        writeAtomic(file, planned.content);
        written++;
        details.push(`${decision.reason}: ${file}`);
    }
    return { written, skipped, details, targets: targets.length };
}
/** Markdown files transcript has flushed, plus any diagnostic warning. */
function flushedMarkdown(dataDir) {
    const dir = join(dataDir, 'markdown');
    let info;
    try {
        info = statSync(dir);
    }
    catch (error) {
        if (error?.code === 'ENOENT')
            return { files: new Set(), warning: null };
        return { files: new Set(), warning: `markdown 目录不可读（${dir}）：${formatError(error)}` };
    }
    if (!info.isDirectory())
        return { files: new Set(), warning: `markdown 路径不是目录：${dir}` };
    try {
        return { files: new Set(readdirSync(dir).filter((file) => file.endsWith('.md'))), warning: null };
    }
    catch (error) {
        return { files: new Set(), warning: `markdown 目录不可读（${dir}）：${formatError(error)}` };
    }
}
/** temp+rename atomic write — the family rule for anything others may read. */
export function writeAtomic(dest, content) {
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    try {
        writeFileSync(tmp, content, 'utf8');
        renameSync(tmp, dest);
    }
    catch (error) {
        try {
            unlinkSync(tmp);
        }
        catch { /* tmp may not exist if writeFileSync failed early */ }
        throw error;
    }
}
function stripOuterQuotes(value, label) {
    const trimmed = value.trim();
    if (!trimmed)
        return { value: '' };
    const first = trimmed[0];
    if (first === '"' || first === "'") {
        if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== first)
            return { value: trimmed, error: `${label}的引号未闭合` };
        return { value: trimmed.slice(1, -1) };
    }
    return { value: trimmed };
}
/** Locate a standalone `--folder` token outside quotes. */
function findFolderFlag(raw) {
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (raw.startsWith('--folder', i)) {
            const beforeOk = i === 0 || /\s/.test(raw[i - 1]);
            const after = i + '--folder'.length;
            const afterOk = after >= raw.length || /\s/.test(raw[after]);
            if (beforeOk && afterOk)
                return i;
        }
    }
    return -1;
}
function tokenizeQuoted(input) {
    const tokens = [];
    let current = '';
    let quote = null;
    let started = false;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            else
                current += ch;
            started = true;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            started = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (started) {
                tokens.push(current);
                current = '';
                started = false;
            }
            continue;
        }
        current += ch;
        started = true;
    }
    if (quote)
        return { tokens, error: '--folder 的子目录引号未闭合' };
    if (started)
        tokens.push(current);
    return { tokens };
}
export function parsePushFileInput(rawInput) {
    const raw = String(rawInput ?? '').trim();
    if (!raw)
        return { error: '用法：/obsidian-push-file <文件路径> [--folder <子目录>]' };
    const flagIndex = findFolderFlag(raw);
    const sourceRaw = flagIndex === -1 ? raw : raw.slice(0, flagIndex).trim();
    let folderRaw;
    if (flagIndex !== -1) {
        folderRaw = raw.slice(flagIndex + '--folder'.length).trim();
        if (!folderRaw)
            return { error: '用法错误：--folder 后缺少子目录' };
    }
    const source = stripOuterQuotes(sourceRaw, '文件路径');
    if (source.error)
        return { error: `用法错误：${source.error}` };
    if (!source.value.trim())
        return { error: '用法：/obsidian-push-file <文件路径> [--folder <子目录>]' };
    if (folderRaw === undefined)
        return { source: source.value };
    const parsedFolder = tokenizeQuoted(folderRaw);
    if (parsedFolder.error)
        return { error: `用法错误：${parsedFolder.error}` };
    if (parsedFolder.tokens.length !== 1 || !parsedFolder.tokens[0]?.trim()) {
        return { error: '用法错误：--folder 后只能跟一个子目录（含空格请加引号）' };
    }
    return { source: source.value, folder: parsedFolder.tokens[0].trim() };
}
export function apply(ctx, config) {
    const log = ctx.logger('obsidian-push');
    if (!config.enabled)
        return void log.info('disabled by config');
    // Zero-config, cross-platform: resolve the vault lazily at each invocation —
    // Windows/macOS/Linux registry paths, user-set vaultDir wins. Resolving late
    // means "open Obsidian once" is enough, even after the plugin already loaded.
    const NO_VAULT_MESSAGE = [
        '没有找到 Obsidian 库。两步解决：',
        '1. 打开 Obsidian，随便进入一个库（首次打开会自动注册到系统配置）',
        '2. 回来重试本命令',
        '也可以在插件配置里手动填 vaultDir（库的完整路径）。',
    ].join('\n');
    const resolveVault = () => {
        if (config.vaultDir)
            return expandHome(config.vaultDir);
        const candidates = registryPaths().map((registry) => {
            try {
                return pickVault(parseVaultRegistry(readFileSync(registry, 'utf8')));
            }
            catch {
                return null;
            }
        });
        return candidates.find((path) => path !== null && path !== '') ?? '';
    };
    const dataDir = config.dataDir ? expandHome(config.dataDir) : join(homedir(), '.dsh', 'transcripts');
    ctx.commands.register({
        name: 'obsidian-push',
        description: '把归档会话转录推送为 Obsidian 笔记：/obsidian-push [sessionId|短id|all]（缺省 all）；整条链一步走完用 /archive',
        input: { hint: '[sessionId|短id|all]' },
        handler: ({ rawInput }) => {
            const vaultDir = resolveVault();
            if (!vaultDir)
                return { kind: 'error', text: NO_VAULT_MESSAGE };
            let read;
            try {
                read = readAllLines(dataDir);
            }
            catch (error) {
                return { kind: 'error', text: `读取转录失败：${formatError(error)}` };
            }
            const warnings = read.warnings.length ? `\n${read.warnings.map((warning) => `⚠ ${warning}`).join('\n')}` : '';
            if (!read.records.length)
                return { kind: 'error', text: `还没有归档转录（${dataDir}）。${warnings}` };
            const groups = groupBySession(read.records);
            const argument = String(rawInput ?? '').trim() || 'all';
            let result;
            try {
                result = pushSessions(groups, argument, { vaultDir, subfolder: config.subfolder, tags: config.tags });
            }
            catch (error) {
                return { kind: 'error', text: `推送失败：${formatError(error)}` };
            }
            if (!result.targets)
                return { kind: 'error', text: `没有匹配 ${argument} 的会话（现有 ${groups.size} 个，短 id 也可以）。${warnings}` };
            return {
                kind: 'success',
                text: `推送完成：${result.written} 写入 / ${result.skipped} 跳过（内容未变）。\n${result.details.slice(0, 10).join('\n')}${warnings}`,
            };
        },
    });
    ctx.commands.register({
        name: 'obsidian-push-file',
        description: '推送任意 markdown 进 Obsidian 库：/obsidian-push-file <文件路径> [--folder <子目录>]（内容未变自动跳过；deep-scan --save 的报告用它归档）',
        input: { hint: '<文件路径> [--folder <子目录>]' },
        handler: ({ rawInput }) => {
            try {
                const parsed = parsePushFileInput(rawInput ?? '');
                if (parsed.error)
                    return { kind: 'error', text: parsed.error };
                const folder = parsed.folder ?? config.subfolder;
                if (isUnsafeRelativePath(folder)) {
                    return { kind: 'error', text: `子目录不安全（不能是绝对路径或包含 ..）：${folder}` };
                }
                const source = expandHome(parsed.source);
                if (!existsSync(source))
                    return { kind: 'error', text: `文件不存在：${source}` };
                if (!statSync(source).isFile())
                    return { kind: 'error', text: `不是文件：${source}` };
                let content;
                try {
                    content = readFileSync(source, 'utf8');
                }
                catch (error) {
                    return { kind: 'error', text: `读不了文件：${formatError(error)}` };
                }
                const vaultDir = resolveVault();
                if (!vaultDir)
                    return { kind: 'error', text: NO_VAULT_MESSAGE };
                const target = join(vaultDir, folder, basename(source));
                let existing = null;
                if (existsSync(target)) {
                    if (!statSync(target).isFile())
                        return { kind: 'error', text: `目标路径不是文件：${target}` };
                    existing = readFileSync(target, 'utf8');
                }
                const decision = decideFile(existing, content);
                if (decision.action === 'skip')
                    return { kind: 'success', text: `跳过（${decision.reason}）：${target}` };
                writeAtomic(target, content);
                return { kind: 'success', text: `${decision.reason}：${target}` };
            }
            catch (error) {
                return { kind: 'error', text: `/obsidian-push-file 内部出错：${formatError(error)}` };
            }
        },
    });
    ctx.commands.register({
        name: 'archive',
        description: '归档链四步一次走完：① 检查 transcript 有没有会话没落 markdown ② 推送到 Obsidian ③ 报告可检索面（transcript-search）④ 刷新会话索引 Index.md（MOC）',
        input: { hint: '[sessionId|短id|all]' },
        handler: ({ rawInput }) => {
            let read;
            try {
                read = readAllLines(dataDir);
            }
            catch (error) {
                return {
                    kind: 'error',
                    text: renderSteps('/archive', [
                        { title: '归档检查', mark: 'bad', detail: formatError(error), next: '检查 transcript dataDir 是否被文件占用或权限不足' },
                    ]),
                };
            }
            const warnings = read.warnings;
            if (!read.records.length) {
                const detail = `转录目录空或不存在（${dataDir}）${warnings.length ? `；${warnings.join('；')}` : ''}`;
                return {
                    kind: 'error',
                    text: renderSteps('/archive', [
                        { title: '归档检查', mark: 'bad', detail, next: '先装 dsh-plugin-transcript，让会话结束时落 transcript-YYYY-MM.jsonl' },
                    ]),
                };
            }
            const groups = groupBySession(read.records);
            const counts = new Map();
            for (const [sessionId, lines] of groups)
                counts.set(sessionId, lines.length);
            const flushed = flushedMarkdown(dataDir);
            const check = checkArchive(counts, flushed.files);
            const steps = [];
            if (flushed.warning) {
                const detail = `${check.sessions} 个会话 / ${check.lines} 行，无法检查 markdown：${flushed.warning}${warnings.length ? `；${warnings.join('；')}` : ''}`;
                steps.push({ title: 'transcript 归档检查', mark: 'warn', detail, next: '检查 dataDir/markdown 是否被文件占用或权限不足' });
            }
            else {
                const detail = check.missing.length
                    ? `${check.sessions} 个会话 / ${check.lines} 行里，${check.missing.length}${check.truncated ? '+' : ''} 个没有 markdown（崩溃或未 dispose）`
                    : `${check.sessions} 个会话 / ${check.lines} 行，markdown 全部齐`;
                const next = check.missing.length
                    ? `在 dsh 里对这些会话跑 /transcript-export；短 id：${check.missing.map((sessionId) => shortId(sessionId)).join(' ')}`
                    : undefined;
                steps.push({
                    title: 'transcript 归档检查',
                    mark: check.missing.length ? 'warn' : warnings.length ? 'warn' : 'ok',
                    detail: warnings.length ? `${detail}；已跳过：${warnings.join('；')}` : detail,
                    ...(next ? { next } : {}),
                });
            }
            const argument = String(rawInput ?? '').trim() || 'all';
            const vaultDir = resolveVault();
            if (!vaultDir) {
                return {
                    kind: 'error',
                    text: renderSteps('/archive', [
                        ...steps,
                        { title: 'Obsidian 推送', mark: 'bad', detail: '没有找到 Obsidian 库', next: '在 Obsidian 里打开一次任意库（自动注册），或在插件配置里填 vaultDir' },
                    ]),
                };
            }
            const pushOptions = { vaultDir, subfolder: config.subfolder, tags: config.tags };
            let pushed;
            try {
                pushed = pushSessions(groups, argument, pushOptions);
            }
            catch (error) {
                return {
                    kind: 'error',
                    text: renderSteps('/archive', [
                        ...steps,
                        { title: 'Obsidian 推送', mark: 'bad', detail: `推送失败：${formatError(error)}`, next: '检查 vaultDir/subfolder 是否被文件占用或只读，再重跑 /archive' },
                    ]),
                };
            }
            steps.push(pushed.targets === 0
                ? { title: 'Obsidian 推送', mark: 'bad', detail: `没有匹配「${argument}」的会话`, next: '/archive all 推全部，或 /archive <短 id>' }
                : pushed.written === 0
                    ? { title: 'Obsidian 推送', mark: 'ok', detail: `${pushed.targets} 个目标全部命中已有笔记，${pushed.skipped} 篇内容未变跳过`, next: `笔记在库里的 ${config.subfolder}/ 下` }
                    : {
                        title: 'Obsidian 推送',
                        mark: 'ok',
                        detail: `写入 ${pushed.written} 篇 · 跳过 ${pushed.skipped} 篇（内容未变）`,
                        next: pushed.details.slice(0, 3).join(' | '),
                    });
            steps.push({
                title: '检索面（transcript-search）',
                mark: 'ok',
                detail: `${check.lines} 行可检索。它每次查询都从 transcript-YYYY-MM.jsonl 重建索引，磁盘上没有索引文件可"刷新"，所以也不存在陈旧索引`,
                next: '随时 /find <关键词>（注意它的短 id 取 8 位，本插件的 markdown 文件名取 12 位）',
            });
            // ④ the MOC: index only sessions whose note actually exists, so a filtered
            // `/archive <id>` never links to notes that were never pushed.
            if (pushed.targets > 0) {
                try {
                    const indexedGroups = new Map();
                    for (const [sessionId, lines] of groups) {
                        const planned = planNote(lines, pushOptions);
                        if (planned && existsSync(planned.path))
                            indexedGroups.set(sessionId, lines);
                    }
                    const indexPath = join(vaultDir, config.subfolder, 'Index.md');
                    writeAtomic(indexPath, buildIndex(indexedGroups, config.subfolder));
                    steps.push({ title: '会话索引（Index.md）', mark: 'ok', detail: `${indexedGroups.size}/${groups.size} 个会话已索引 → ${indexPath}`, next: '在 Obsidian 里把 Index.md 固定或建 Dataview 面板都行' });
                }
                catch (error) {
                    steps.push({ title: '会话索引（Index.md）', mark: 'bad', detail: `索引写不进去：${formatError(error)}`, next: '检查库目录是否只读，或路径是否被同步盘锁住' });
                }
            }
            else {
                steps.push({ title: '会话索引（Index.md）', mark: 'bad', detail: '本轮没有推送任何会话，索引未刷新', next: '先解决推送步骤，再重跑 /archive' });
            }
            const verdict = flushed.warning ? `归档检查受阻——${flushed.warning}` : archiveVerdict(check, pushed.written, pushed.skipped);
            return { kind: 'success', text: `${renderSteps('/archive', steps)}\n\n判定：${verdict}` };
        },
    });
    log.info(`mounted · vault=resolve-at-invocation · subfolder=${config.subfolder}`);
}
//# sourceMappingURL=plugin.js.map