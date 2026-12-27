# M08-05 · Codex CLI 压缩 Hook 核验

**判断**　普通 CLI 能执行压缩 Hook，但仅凭回调无法区分同轮多次压缩与重复投递。不能用 `turn_id`、整包哈希或到达顺序配对，保留手动恢复。

## 本机实测

2026-12-27，Windows x64，`codex-cli 0.180.0-alpha.5.1`。隔离 `CODEX_HOME`、用户目录和环境变量，只用合成根会话与回环模拟模型。命令 Hook 从 stdin 读 JSON。

- **临时声明**　`features list` 显示 `hooks` 默认开启。该版没有 `codex hooks` 或 `codex debug hooks` 子命令。`-c hooks.PreCompact=…`、`-c hooks.PostCompact=…` 能注册命令，帮助已标记 `-c` 弃用。
- **信任**　只信任项目时，`exec` 压缩两次，零回调。交互式 `/hooks` 审核后，隔离的 `config.toml` 在 `hooks.state` 下保存 `trusted_hash`。重启沿用原声明可执行，省略声明则无回调。只改 Pre 命令后仅它待复审，`exec` 仍收到两次 Post。
- **实收字段**　Pre 和 Post 均只有 `hook_event_name`、`session_id`、`turn_id`、`cwd`、`model`、`transcript_path`、`trigger`。手动 `/compact` 的触发值为 `manual`，自动为 `auto`。`--ephemeral` 下路径为 `null`。样本无 `agent_id`、压缩 ID 或摘要。
- **同轮反例**　审核后正常运行 `exec`，单轮两次工具调用，模拟用量两次超过 30,000 token 阈值。合成记录有一个 `task_started`、两条 `window_id` 不同的 `compacted`。实收两组 `PreCompact → PostCompact → SessionStart(source=compact)`。两次 Pre 逐字段相同，两次 Post 也逐字段相同。SessionStart 没有 `turn_id`。
- **中断**　`resume` 中手动压缩时按 Esc，记录为 `turn_aborted`。在仅含合成 Hook 的对照组用 `--dangerously-bypass-hook-trust`，分别让 Pre 返回 `continue=false`、压缩请求返回 HTTP 400。三例均只有 Pre，没有 Post。

## 可选接法与局限

由用户审核固定命令，勿绕过本次调用中所有 Hook 的信任检查。宿主须独立核验连接、根线程、项目和当前绑定。子代理未测，不能用缺失的 `agent_id` 认定根身份。经核验的 Pre 可[只做本地保存](precompact.ts)，无键 Post [只触发检查](lifecycle.ts)。不扫描历史补键，不注入正文。只有可信来源另行提供单次压缩的稳定标识并确认成功，才可推进代次。

[官方配置与信任](https://developers.openai.com/codex/hooks/#review-and-trust-hooks) · [PreCompact](https://developers.openai.com/codex/hooks/#precompact) · [PostCompact](https://developers.openai.com/codex/hooks/#postcompact) · [上游输入结构（main）](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/schema.rs)
