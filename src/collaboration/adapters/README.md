# Agent 会话识别与接入可行性

2026-12-20 · M06-01 · Windows x64 · Node 24.16.0

**支持用户指定的本机 Codex 根会话档案映射。** 仍然使用手工交接。没有任何工具通过在线调用方身份认证、授权读取与逐项接收验收。

## 本机档案配对

1. 打开已保存的 Codex 档案。侧栏只发送档案 ID、快照版本和请求 ID。Host 检查本机、信任状态、已选根、档案工具和命令记录。一次只接受一个确认，90 秒过期。远程、未知工具、未明确标识的子代理均保留手工路径。
2. 本机管理者在 VS Code 原生窗口选择 `CODEX_HOME/sessions/YYYY/MM/DD/rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl`，默认根为 `~/.codex`。只使用宿主环境或默认目录，忽略统计页自定义扫描路径。核对项目、档案及新旧线程 ID 后确认。取消不会变更已有记录。
3. Host 只启动随扩展打包的 `pairing-worker.cjs`，继承当前用户，使用独占 stdin/stdout 管道。每次使用全新的随机 UUID，目标与挑战一同发入管道。请求以 EOF 结束，最多 16 KiB，5 秒内只接受该子进程正常退出且返回恰好 36 字节匹配值。多帧、截断、超时、取消都关闭这次管道。无监听端口、常驻服务、空闲轮询或凭据文件。
4. 子进程验证系统用户、路径和文件身份，按块读取首行，首条记录上限 128 KiB，只解析 `session_meta`。文件名必须与 ID 一致，来源限 `cli`、`vscode`，拒绝已知子代理字段、目录越界、路径重定向、硬链接、错误项目和不明来源。Windows 仅规范化盘符。不会扫描目录、解析后续轮次、启动 Codex 或写入源文件。隔离实验中即便只执行 App Server 初始化和线程查询，也产生了工具自身的状态文件，因此没有将该方案用于用户数据目录。
5. 配对成功后 Host 重查视图、项目、连接，数据库按快照版本写入。每次替换都生成新绑定 ID，旧绑定立即失效。解除绑定、退出或切换协作组、删除组或档案也会撤权。解绑保留手工历史和原始会话。视图销毁、换根、失信或退出会取消尚未提交的配对，已保存映射仍在原项目。已经发出的数据库提交如遇中断应重开详情核对。

**授权边界**　这条连接只认证宿主自带的文件核验进程。文件由本机用户控制，可被同一用户伪造。绑定不能证明在线 Agent 正在发言，不能据此发放读取、发送或回执权限。后续通道必须独立验证发起线程，并在每次读取及外发前重查当前绑定 ID、项目、成员资格和精确授权。禁止以文件名、CLI 参数、显示名或客户端声称的 ID 替代在线证明。当前不接收第三方入站连接。

**复验**　`npm test` 构建四个入口。见 [存储用例](../../../tests/agent-binding.test.mjs)、[管道用例](../../../tests/agent-transport.test.mjs)、[控制器](../../../tests/collaboration-host.test.mjs) 和 [侧栏](../../../tests/webview.test.mjs)。VS Code [宿主测试](../../../tests/vscode/host.ts) 使用临时合成档案调用实际打包的子进程。未接触用户会话，也未模拟用户在原生对话框中的点击。

## 接收授权

M06-04 落地本地许可和目标读取检查。在线 Agent 的身份认证、主动拉取和接收回执仍待接入。不要将档案绑定、授权、手工复制、实际接收合并为一个状态。

- **预览**　沿用 M04 单目标预览。仅对已绑定且未暂停的档案显示授权区。预览保留 5 分钟。Webview 只能提交预览 ID 和逐项勾选的关键序号。档案 ID、绑定代次、摘要、完整修订集合和到期时间由宿主及 Worker 确定。
- **写入**　[预览控制器](../host/previews.ts)消费该预览一次。[存储服务](../storage/store-approvals.ts)在写事务内核对状态版本、绑定、有效成员、订阅、来源、修订状态、全部关键序号、预览摘要和期限，整批成功或整批回滚。Schema v4 迁移保留 v3 绑定，已有档案和历史回执不会生成任何许可。
- **范围**　许可只允许指定成员和绑定代次读取所选共享修订的 `target-context` 投影。有效期从写入开始计算 15 分钟，按访问时间检查，无轮询。私有角色、笔记、恢复与总结都不属于本次许可。即使接收模式为自动，当前版本仍要求显式批准。
- **失效**　可在接收记录逐条撤销。替换、撤回、删除正文撤销对应修订。档案或订阅实际变化清除该目标的许可。换绑、解绑、退组、换组和删除通过绑定外键级联撤销。再次绑定相同线程不继承旧许可。无关发布不会使已批准的其他修订失效。
- **读取**　列表、单项、搜索和指定序号请求统一经过 `authorizedContext`，在同一快照内重新核验目标、权限交集、当前修订和逐项摘要。搜索仅匹配脱敏后的授权文本。单次最多返回 100 条，无权与不存在均返回空数组，无全局版本、标题提示或命中总量。此函数仅供可信内部调用。Webview 不接受目标读取请求。
- **接入条件**　后续适配器必须先完成在线身份核验，由宿主构造 `VerifiedTarget`，不得反序列化客户端提交的身份、信任标记或权限。M06-05 还需在计划领取和写出前重检权限，复用 M05 选择器。禁止向 Agent 透传管理者的预览、收件箱或原始存储结果。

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
