# Agent 会话识别与接入可行性

2026-12-20 · M06-01 · Windows x64 · Node 24.16.0

**建议先用 Codex App Server 验证受控连接的绑定，再验证 Antigravity 的原生入口。** 同一临时工作区的两个 Codex 根线程能在测试工具端分别识别。还没有任何工具通过 Extensor 的身份认证、授权读取和逐项接收验收。扩展继续提供手工预览、复制和独立确认。

## 如何解读结果

- **支持**只覆盖表中给出的版本、入口和实际执行过的动作。文档能力、合成样本和本机观测分列。
- **未支持**表示当前路径明确不提供某项能力，或有效的两组观测发生混淆。**未知**表示输入不完整、未运行、受登录限制或证据不足。两种情况都保持手工模式。
- 评估一次只比较同一工具、安装实例、执行环境和已选根内的 A → B → A。预期身份由实验驱动独立记录，不能从待核对的请求反推。版本、入口或执行位置变化后重测。
- 本目录里的 [探测函数](probe.ts) 仅判定给定样本能否区分会话。它没有授权能力。合成输入得到 `supported` 只验证字段规则，不登记工具实测结果。

## 能力矩阵

| 工具与实测范围 | 原生会话与子代理 | 按需读取与接收证据 | 压缩、历史与限制 |
| --- | --- | --- | --- |
| Antigravity App 2.39.0，已核对安装版本，真实 Hook 未测 | [Google Hooks](https://antigravity.google/docs/hooks/) 自 App 2.38.0 起列出 `rootConversationId`。根会话与 `conversationId` 相同，子代理需同时保留两个 ID。单根探测检查 `workspacePaths` | [MCP](https://antigravity.google/docs/mcp/) 有工具入口，当前无法证明该入口能携带和 Hook 一致的会话身份。拉取与回执未知 | [压缩命令](https://antigravity.google/docs/commands/compact/) 有检查点摘要。未验证本地 `CHECKPOINT` 行边界、重复事件及调用序号重置。新版注入步骤可跨轮保留 |
| agy CLI 1.6.1，Google 扩展下载的后端，单独启动 ACP | Hook 自 CLI 1.5.22 起提供同类根 ID。[无界面输出](https://antigravity.google/docs/cli/headless/) 使用 `conversation_id`。它与 ACP 的 `sessionId` 及 Hook ID 的关系未知 | [ACP](https://antigravity.google/docs/cli/acp/) 初始化支持协议 1。无凭据时 `session/new` 返回 `-32000` 并要求认证。未创建双会话，MCP 读取与回执未知 | CLI 可恢复指定会话。未验证 Hook 历史、压缩事件及注入持久化。不会把 CLI 的结果套用到 [VS Code 扩展](https://antigravity.google/docs/ide/extensions/vscode/) 1.14.0 的现有窗口 |
| Codex CLI 0.179.0-alpha.5.1，独立 [App Server](https://developers.openai.com/codex/app-server) 子进程 | 两个新根线程的 `thread.id` 分离，测试工具实收 `_meta.threadId` 与发起线程对应。[Hook](https://developers.openai.com/codex/hooks) 的子代理可复用父 `session_id`，需要事件级 `agent_id`。子代理未实测 | 支持由实验驱动在各自线程上调用本地 MCP 工具。模型自主拉取、已打开的 IDE 标签、受信任绑定与逐项回执均未知 | 测试线程设置 `ephemeral=true`，响应中 `path=null`。未调用模型，未验证普通会话持久化。文档有 PreCompact 和 PostCompact，超长 Hook 输出可能写入临时文件 |
| Claude Code，本机未找到可执行文件，只有合成验证 | [Hook](https://code.claude.com/docs/en/hooks) 使用 `session_id` 与 `agent_id`。子代理事件缺 ID 时停止判定。合成日志的 `isSidechain`、`agentId` 只做反向核对 | [MCP](https://code.claude.com/docs/en/mcp) 有工具入口。未证实工具调用方与某个 Hook 处于同一会话，主动读取与回执未知 | [本地会话](https://code.claude.com/docs/en/how-claude-code-works) 通常以 JSONL 保存消息、工具调用及结果。PreCompact 可指导摘要，PostCompact 可收到摘要。未验证私有内容是否会残留 |

[标准 MCP 工具调用](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)可以由模型选择触发。注册工具不能保证下一轮一定调用。工具成功返回只证明通道完成调用，不能据此写入已接收、已理解或已完成。即使传入相同线程 ID，未经配对的连接也不得得到任何业务数据。

## 复现实验

在项目根使用已安装的开发依赖。命令仅接受自行确认过的原生可执行文件绝对路径。示例使用本机已发现的位置，路径随安装方式变化。

```powershell
node --import tsx --test tests/agent-probe.test.mjs
node --import tsx scripts/probe-agent.mjs codex (Get-Command codex.exe).Source
node --import tsx scripts/probe-agent.mjs agy "$env:USERPROFILE\.gemini\bin\agy.exe"
```

[开发探测脚本](../../../scripts/probe-agent.mjs)使用临时工作区、独立数据根、最小子进程环境和标准输入输出。它不继承用户的 API 密钥变量，不安装 Hook，不写入用户配置。测试结束关闭子进程并清理本次临时目录。脚本不执行模型轮次，输出中没有线程 ID、聊天、令牌和原始协议帧。请勿把实际会话、账号凭据或生产 MCP 服务传给脚本。

1. **Codex**。初始化独立 App Server，同根创建两个临时根线程，检查当前加载列表只有这两个 ID。仅给实验线程传入[本地测试工具](../../../tests/fixtures/mcp-thread-probe.mjs)。依次调用 A、B、A，三次业务参数均为 `{}`。工具只回显收到的线程字段，驱动核对三次观测。当前得到 `threads=2`、`calls=3`、`correlation=supported`。环境变量、进程号、窗口名、工作目录没有参与会话区分。
2. **agy**。禁用遥测和默认自定义项，使用隔离数据目录启动 `agy acp`。握手后请求空工具列表的新会话。遇到认证要求立即停止，不触发登录。当前输出 `sessions=authentication-required`。进程正常结束只表示探测完成。即使后续能建立两个 ACP 会话，仍需核对实际工具调用的来源。
3. **合成反例**。[回归测试](../../../tests/agent-probe.test.mjs)覆盖同一工作区的不同会话、错误工作区、父子代理、计数器重置、Claude 字段冲突、伪造业务参数及 B 的结果迟到至 A。缺少字段时不回退到用量日志、最近会话或用户标题。现有手工路径由原策略控制。

## 实机补验清单

只用经许可的隔离测试会话与无敏感内容的固定标记。以下各项尚未通过，不能用安装版本或模拟回包替代。

1. **Antigravity 双会话**。分别在 App 和 VS Code 侧栏开两个同名根会话。将会话 A、B 指向同一临时根，重复 A → B → A，再由 A 发起一个子任务。核对根 ID、当前 ID、工具入口与已选根。多根、空根、缺失根 ID 或仅有工作目录时停用。官方字段为小写开头的 `workspacePaths`，不要将进程工作目录当作项目归属。
2. **压缩边界**。在同一会话内执行多步调用、下一轮和一次显式压缩。记录每轮首尾的 `invocationNum` 与 `initialNumSteps`，检查压缩前后、重开后的完整记录边界和重复观察次数。不得从调用序号归零或 Token 降低推断压缩完成。未证实的 `CHECKPOINT` 不推进代次。
3. **历史留存**。Google 已弃用 `ephemeralMessage`，文档说明注入的 `systemMessage` 和 `userMessage` 会留在后续对话历史。不要用字段名推断不落盘。按独立版本测试无敏感标记能否在下一轮、重开、导出与隔离日志中找到。只记录是否命中，不保存正文。未验证时禁止向此入口发送私有笔记。
4. **Claude 父子隔离**。用一个主会话和两个子代理对照 Hook 与各自的合成任务日志。要求两个子代理可区分，日志只可否决冲突，不可补齐缺失身份。单独核对工具调用与 Hook 的来源关联。
5. **真实通道门槛**。下一步先确定受信任的连接与原生会话如何配对，验证断开、换绑、撤权以及另一连接使用同一声明时的行为。只在明确授权后测试一条合成决策。步骤未完成之前维持手工交接。
