# dsh-plugin-obsidian-push

> 🧩 **dsh 插件家族**（22 件）：总目录 **[dsh-plugin-family](https://github.com/121212165/dsh-plugin-family)** ｜ 明星插件：**[ide-hub](https://github.com/121212165/dsh-plugin-ide-hub)** 跨 IDE 统一管理 · **[task-forge](https://github.com/121212165/dsh-plugin-task-forge)** 跨窗口无损交接 · **[quota](https://github.com/121212165/dsh-plugin-quota)** 实时用量仪表

**EN** · Pushes archived transcripts (from dsh-plugin-transcript) into an Obsidian vault as Markdown with YAML frontmatter, filename `YYYY-MM-DD-<short session id>.md`, deduped by content hash so a re-run skips what has not changed (`/obsidian-push`), and `/archive` walks the whole chain (归档检查 → 推送 → 检索面 → 会话索引) in one command. · 37 `node --test` green (27 original + 10 Round-3 regressions) · live-mounted and exercised in an isolated DeepSeek Harness `0.2.2-rc.1` profile · 14 command-only diagnostics + 100 baseline + 100 Play-A real model calls (200 effective calls).

DeepSeek Harness (dsh) 插件：把归档的会话转录推送成 Obsidian 笔记——YAML frontmatter（title/date/session/tags，Obsidian 属性面板直接可读）、正文按时间排序渲染用户/助手/工具行，按内容哈希幂等去重。数据源是 [dsh-plugin-transcript](https://github.com/121212165/dsh-plugin-transcript) 的 JSONL 边车（同 schema 同默认目录，契约互通）。

同系列：[cost-ledger](https://github.com/121212165/dsh-plugin-cost-ledger) · [session-insights](https://github.com/121212165/dsh-plugin-session-insights) · [transcript-search](https://github.com/121212165/dsh-plugin-transcript-search) · [relay-quota](https://github.com/121212165/dsh-plugin-relay-quota)。

## 功能

- **`/obsidian-push [sessionId|all]`**：把一个或全部会话渲染为 `vaultDir/subfolder/日期-会话短id.md`；完整 id、任意前缀、8 位或 12 位短 id 都认。
- **`/obsidian-push-file "<源文件>" [--folder "<子目录>"]`**：把一份外部 Markdown 报告复制进 vault（支持带空格/引号路径，目标为目录时报可读错误，子目录拒绝绝对路径和 `..`）。
- **幂等**：内容没变的会话跳过（哈希比对），转录更新过的会话覆盖写入——反复推送安全。
- **只读边车**：本插件从不写 transcript 的 JSONL，只往库里写 Markdown。

## /archive：整条链一步走完

推送只是链条的中段。单独跑 `/obsidian-push` 看不出"有没有会话根本没归档"，也看不出"检索面通不通"，所以 `/archive` 按四步各出一行状态（`✓/△/⚠`），需要时给下一步动作：

1. **transcript 归档检查** — 数 `transcript-YYYY-MM.jsonl` 里的会话与行数，和 `<dataDir>/markdown/<short12>.md` 对账；没落 markdown 的就是崩在 dispose 之前的会话，直接列出短 id 让你去 `/transcript-export` 补。损坏行或非文件条目会给出 `⚠` 警告而不是静默丢弃；`markdown` 路径不可用时会明确报"归档检查受阻"。
2. **Obsidian 推送** — 原来的推送（内容哈希去重、未变跳过），但把"多少篇新写 / 多少篇已一致"放进步骤行；`dataDir` 或 vault 路径被文件占用时返回可读中文错误（不抛 `ENOTDIR/EISDIR` 裸异常）。
3. **检索面** — 报告有多少行可被 dsh-plugin-transcript-search 检索，并如实说明**它每次查询都重建索引、磁盘上没有索引文件可"刷新"**——这一步不假装做"刷新"，只报可检索面和两个坑（它的短 id 取 8 位，本插件的 markdown 文件名取 12 位）。
4. **会话索引（Index.md）** — 把本轮实际存在笔记的会话写入 `vault/subfolder/Index.md`，标题中的 `|`、`]`、`\` 做 wikilink 转义；`/archive <filter>` 只索引真实存在的笔记，不产生死链。

最后 `判定：` 一句话说清链上哪一环卡住。

## 健壮性边界（Round 3 修复）

- `expandHome` 只展开裸 `~`、`~/...`、`~\...`；`~foo` 保持字面量。
- transcript JSONL 中的损坏行（汇总提示 `损坏已跳过`）、非文件条目（提示 `不是文件，已跳过`，如 `transcript-YYYY-MM.jsonl` 被目录占用）跳过并给出 `⚠` 警告；`dataDir`/`markdown` 路径被文件占用时返回中文可读错误。
- `writeAtomic` 在 rename 失败时清理 `<dest>.<pid>.tmp`，不遗留临时文件。
- `/obsidian-push-file`（`parsePushFileInput`）支持引号包裹的带空格路径和 `--folder "带 空格 目录"`；缺 `--folder` 值或引号未闭合时报用法错误。
- `--folder` / 配置 `subfolder` 拒绝绝对路径、盘符和 `..` 段；会话短 id 会清洗路径分隔字符，防止目录逃逸。
- frontmatter 的 title/session/tags 等标量在含换行、引号、控制字符时使用安全双引号转义，防止 YAML 注入；普通 UUID/ISO/英文 tag 保持原格式。
- Index wikilink 标题转义 `\`、`[`、`]`、`|`，避免别名破坏链接结构。

```yaml
- insert:
    - id: obsidian-push
      name: dsh-plugin-obsidian-push
      config:
        enabled: true
        vaultDir: "~/obsidian/MyVault"  # 必填
        subfolder: dsh-sessions
        tags: [dsh, session]
        # dataDir: ~/.dsh/transcripts   # 默认与 transcript 一致
```

## 安装

三步，实测于 `@deepseek-ai/dsh@0.2.2-rc.1`（需 `pnpm` 在 PATH 上）：

```sh
# ① 装进 profile：dsh plugin 把参数原样转发给 pnpm，git 包会自动跑 prepare 构建 lib/
dsh plugin --profile web add github:121212165/dsh-plugin-obsidian-push
```

② 把本仓库根目录 `cordis.patch.yml` 的内容**并进** `$DSH_HOME/profiles/web/cordis.patch.yml`。
该文件默认是 `[]`，所以要么整份替换，要么把 insert 条目并进同一个数组；**不要直接追加**——
追加会形成两个 YAML 文档，启动即报
`failed to parse overlay ... end of the stream or a document separator is expected`（本机实测踩过）。

③ 重启 dsh。配置层与 client 半都要重启才生效（客户端按 boot 时算出的内容 rev 下发，硬刷新浏览器没用）。

自检挂载：`dsh --profile web --dump-config | grep dsh-plugin-obsidian-push`，应看到该条目。

## 验证状态

- **单元测试**：`npm run check`（`node --test` + `tsc --noEmit` + build）37/37 全绿——原有 27 条（`push.test.ts`、`plugin.test.ts`、`archive.test.ts`）+ 新增 10 条 `Round-3` 回归（`OP-REG-01..10`）。这 10 条在未修复原版上为 0/10 失败，修复后 10/10 通过，覆盖 `~foo`、阻塞路径、坏行/非文件条目、原子写 tmp 清理、带引号 push-file、路径逃逸、YAML 注入、markdown 目录不可用、wikilink 转义、`/archive <filter>` 只索引已存在笔记。
- **真实 DSH 隔离验证**：在独立 `DSH_HOME` / profile 下以 `@deepseek-ai/dsh@0.2.2-rc.1` live mount 插件；14 例命令-only 诊断（7 场景 × 原版/修复版，0 模型调用）验证上述缺陷原版可复现、修复版给出可读结果或拒绝不安全路径。
- **真实模型调用**：修复版在隔离 profile 下完成 **100 次基线 + 100 次玩法 A 共 200 次有效模型调用**（`fuli/gpt-6.2-sol` 主路由、`fuli/gpt-6.2-astra` 兜底；未使用 `jia` 与已停用的 `gpt-6.3-astra`）。基线覆盖 `/obsidian-push <sessionId>` + `/archive <sessionId>` 与 5 类产物读取；玩法 A 覆盖 `/obsidian-push all`、`/archive all`、`/obsidian-push-file "<带空格路径>" --folder "<带空格目录>"`、共享会话增量更新、带 `|` / `]]` 标题的 Index 转义与报告导入。所有断言、账本、命令输出、vault 产物与无临时文件检查均通过；未触碰真实 `~/.dsh`。
- **测试隔离**：所有测试用 `mkdtempSync` / 隔离 `DSH_HOME`，不触碰真实 `~/.dsh` 或真实 vault。