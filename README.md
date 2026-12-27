<h1 align="center">
<picture>
  <source type="image/svg+xml" srcset="media/readme/hero.svg">
  <img src="media/readme/hero.png" width="100%" alt="Extensor · VS Code 里的多会话协作与 AI 用量统计">
</picture>
</h1>

<p align="center">
  <strong>在 Codex、Claude Code、Antigravity 和 agy CLI 之间交接任务。</strong>
</p> ·
  <a href="#开发路线">开发路线</a>
<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#第一次交接">第一次交接</a> ·
  <a href="#压缩后恢复">压缩后恢复</a> ·
  <a href="#用量统计">用量统计</a> ·
  <a href="#codex-按需拉取">Codex 拉取</a> ·
  <a href="#claude-code-按需拉取">Claude Code 拉取</a> ·
  <a href="#antigravity-与-agy-cli">Antigravity 交接</a> ·
  <a href="#配置与开发">配置与开发</a>
</p>

Codex 改了两次接口，Claude Code 的测试跟上了吗？对话压缩后，哪些问题还没解决？

**Extensor** 在本机按项目记录每个会话的职责、收到的约定和未解决的问题。交接前，你可以预览目标会话将收到的正文。手动协作和用量统计无需配置模型密钥。

| 侧栏 | 能做什么 |
| --- | --- |
| **会话** | 保存职责和私有笔记，核实接收记录，恢复或接续任务 |
| **共享记忆** | 发布、替代和撤回约定，追踪依赖并查看每一版的接收回执 |
| **统计** | 按工作区或全局查看四个来源的请求数和 Token 用量 |

## 安装

使用 **VS Code 1.101.0+**。从源码打包还需要 **Node.js 22.13.0+** 和 npm。

```bash
git clone https://github.com/RevCol9/VS2Extensor.git
cd VS2Extensor
npm ci
npm run package
code --install-extension extensor-0.1.0.vsix
```

已有 VSIX 时，在 VS Code 的扩展视图选择 **… → 从 VSIX 安装** 即可。打开活动栏里的 **Extensor**，或从命令面板运行 `Extensor: 打开协作与用量面板`。

只想看用量？直接进入 [统计](#用量统计)，无需创建协作组。使用协作功能时请打开受信任的本地项目。多根工作区需先选定一个项目根目录。

## 第一次交接

以订单服务为例。下面的图使用虚构的项目和统计数据，展示操作流程。

<picture>
  <source type="image/svg+xml" srcset="media/readme/handoff.svg">
  <img src="media/readme/handoff.png" width="100%" alt="Codex 发布订单分页约定。Claude Code 会话粘贴交接内容后，仍需核实接收。">
</picture>

1. **建立档案。** 在「会话」点「新建协作组」，取名「订单服务」。用「添加会话」分别建立 Codex 接口档案和 Claude Code 测试档案，让测试会话订阅「接口协议」。
2. **发布一条约定。** 在「共享记忆」点「发布更新」，选择代表接口会话发布，主题选「接口协议」。写下 `next_cursor 为空时停止翻页`，发布到协作组。
3. **把约定交给测试会话。** 打开测试会话的「接收记录 → 核实与交接」，勾选修订，生成交接预览。检查正文后点「复制交接内容」，粘贴到 Claude Code。
4. **核实接收。** 确认测试会话收到正确版本后，再点「核实已收到」。下次打开接收记录，就能区分哪些版本已收到，哪些还待交接。

> **复制不会自动记为接收。** 你可以先检查剪贴板内容，发现问题时重新生成预览。Extensor 不会往已打开的聊天窗口自动输入文字。

## 待处理事项

在「会话」首页点「组内待办」查看全组，或在会话详情的「接收记录」点「待办」只看这个目标。点版本号核对约定，点会话名查看接收记录。选择「去交接」或「去核实」可以直接定位目标版本，仍需手动勾选。每个会话的每条修订只计一次。

| 类别 | 该做什么 |
| --- | --- |
| 前置失效 | 检查依赖的版本、主题订阅和交接上限。这类修订不计入可领取数量，批量勾选也会跳过。已接收的旧版本仍保留回执。确认兼容后发布替代版本。 |
| 待核实 | 区分已授权未发送、已交给通道、结果未知和发送失败。先核对目标会话，只有实际收到才确认。 |
| 待批准 | 检查需要逐次确认的更新和关键变更。可手工交接，已绑定的 Codex 或 Claude Code 根会话也可在预览后批准读取。 |

例如，测试会话已收到依赖 v2 的测试约定 v3。接口 v4 替代 v2 后，v3 会列入「前置失效」。v3 的原回执仍保留，v4 单独核对。暂停接收的会话和仅可手工领取的普通更新不计入待办总数。

## 约定改版后

当接口从判断空游标改为读取 `has_more`，旧测试也需要复核。发布测试约定时，在「前置修订」里选中对应的接口版本，就能记录这层关系。

<picture>
  <source type="image/svg+xml" srcset="media/readme/revisions.svg">
  <img src="media/readme/revisions.png" width="100%" alt="v3 测试依赖 v2。v4 替换 v2 后，核对测试并发布依赖 v4 的 v5。">
</picture>

- **前置固定到具体版本。** 图中的 v2 失效后，依赖它的 v3 会暂缓进入恢复、接续或拉取正文。核对新协议后，发布 v5 并把前置改为 v4。
- **交接时带齐前置。** 勾选要交接的修订和必要前置。已接收的版本可通过「显示已接收的前置修订」补选。系统会把前置排在结论之前。接收会话自己发布的前置仅核对版本，无需勾选。这类批次只支持手工交接。
- **订阅、批准和接收分别记录。** 订阅决定关注哪些主题。关键变更需要逐项核对，依赖关系也不会给其他会话增加读取权限。

**谁确认了哪一版？** 在「共享记忆」打开一条约定，点「协作时间线」。若约定已撤回，可先把「现行修订」切到「全部历史」。点开某一版的回执，就能区分手工核实和 Agent 回执。测试会话确认过 v2，不能据此认定它也收到 v4。

时间线列出当前组中业务键相同的版本。撤回后用原业务键重新发布，会另列一次发布，不会标为替代。已清除正文的版本不出现在时间线里。来源和回执只显示当前仍在组内并订阅该版主题的会话，名称取自当前档案。更换组再回来也不会重新显示原身份。交接与恢复沿用相同的署名规则。旧数据没有撤回时间时会明确标注。

<details>
<summary>如何填写前置修订，如何处理已有约定？</summary>

可以从本组有效修订中选择，也可填写 `v2, v5`。当前修订与全部直接、间接前置去重后合计最多 100 项。旧修订超限时，可在详情中替代为精简后的新版本。发布替代版本时默认沿用旧依赖，可以修改或清空。历史数据升级时保留原有替代关系，不会自动推断前置。

前置被替代、撤回或清除后，请检查依赖它的下游约定。若某个前置已单独发送，或整组超出一次拉取的预算，可改用手工交接并逐项核实。

</details>

## 压缩后恢复

测试写到一半，对话压缩了。之前记下的“游标过期返回什么错误码”还没解决。只要在会话中把它登记为阻塞项，它就会跨代保留，直到手动关闭。

<picture>
  <source type="image/svg+xml" srcset="media/readme/restore.svg">
  <img src="media/readme/restore.png" width="100%" alt="根据已保存的会话职责、有效约定和未关闭阻塞项，生成测试会话的恢复预览。">
</picture>

在会话详情中点 **手动恢复预览**，核对约定版本、未纳入的内容和待办问题，再点 **复制恢复正文**。粘贴回原会话并核实后，点 **确认本代已恢复**。

本会话已接收或发布的修订超过 100 条时，先按每页 30 条选择本次任务范围，再核对已知前置。范围外的历史和失效提醒不会进入正文。手动恢复和跨工具接续的正文最多 32 KiB。

**从 Extensor 发起一次 Codex 压缩**　实验性功能，限 Windows x64 本机、Codex 扩展 `26.1218.51550` 和内置 CLI `0.180.0-alpha.5.1`。

1. 保存笔记和阻塞项，[绑定当前项目的 Codex 根会话](#查找本机-codex-会话)。先停止拉取，关闭正在使用同一线程的终端或聊天窗口。
2. 在会话详情点 **在 Codex 中压缩…**，核对原生确认框里的工作区和线程。确认后，Codex 会恢复这个线程并压缩上下文，可能调用模型、产生费用并更新自己的会话历史。
3. 收到压缩开始事件后，Extensor 登记本地保存时间。只有同一次压缩明确成功，才推进一代并提示恢复。角色、规则、工作笔记和共享约定不会自动发给 Codex。

只识别从这个入口发起的压缩。其他窗口的 `/compact`、自动压缩、未核验的版本和其他工具仍可手动恢复。结果不明时请先核对原会话再决定是否重试。恢复使用已保存的内容，无法找回未记录的聊天历史。必需内容超出预算时，扩展会阻止复制并提示原因。

<details>
<summary>想换一个工具继续做，哪些内容会跟过去？</summary>

在会话详情中选择「跨工具接续」，再选择新建独立目标或交给已有会话。

- 新建独立目标时请填写目标职责。独立、跨组或暂停接收的目标都不会附带源组约定。目标保留自己的职责，不继承源会话的私有规则、许可或回执。私有工作笔记默认不带出。
- 交给同组已有会话时，只考虑双方仍订阅、源会话已收到或发布的有效约定。目标尚未收到或发布的部分，需要逐项核对，再点「确认所选并更新预览」。这次确认只对当前预览有效。
- 若项目在预览后发生变化，请重新生成。复制前会复核项目版本，但数据库检查与系统剪贴板写入之间仍可能发生并发变更。

</details>

## 用量统计

打开「统计」，先选 **当前工作区** 或 **全局**，再看全部、近 7 日、今日或某一天的记录。发现某天请求突增时，可以继续查看 Agent 分布、模型分布和最近请求。

**当前工作区** 按日志中的项目路径筛选。以 `/repo` 为例，`/repo/src/../app` 计入当前工作区，`/repo/../other` 只在全局可见。打开多个根目录时，同一条记录只统计一次。

<picture>
  <source type="image/svg+xml" srcset="media/readme/usage.svg">
  <img src="media/readme/usage.png" width="100%" alt="示例数据，本周共 840 次请求，周四最多，达 175 次。126 万 Token 中，Codex 占 40%，Claude Code 占 30%，Antigravity 占 20%，agy CLI 占 10%。">
</picture>

支持 **Antigravity 桌面端、agy CLI、Codex 和 Claude Code**。统计来自工具写入的本机记录，无法精确归到某个协作档案，也不会推算节省了多少 Token。

**某个来源突然读不到了？** 桌面端与 agy CLI 分别保留上次完整结果。一个来源失效时，另一个继续更新。面板和状态栏计入可用的旧值，标明过期情况。多个来源共用一行时，显示过期来源中最早的成功读取时间。重启后若仅有文件缓存，会提示时间未知。成功读到的空目录按零条计算。

完整统计快照仅在当前扩展进程内复用，按来源、目录和统计范围隔离。Codex 和 Claude Code 另有本机文件缓存。遇到损坏或尚未写完的 JSONL，扩展优先复用该文件的可信记录，并继续更新可读文件。没有可靠数据时，请查看「不可用」或「不完整」提示。修复来源后点「重试扫描」。

同步或迁移日志后，Codex 和 Claude Code 会在各自来源内按可靠的会话和请求标识合并重复记录。缺少稳定标识的记录分别统计，即使时间和 Token 数相同。

**只使用 agy CLI 也能统计。** 保持 `extensor.includeCli` 开启，无需创建 Antigravity 桌面端目录。默认查找 `~/.gemini/antigravity-cli`。如果日志放在别处，用 `ANTIGRAVITY_CLI_DATA_DIR` 指向包含 `conversations` 的 CLI 根目录。记录缺少工作区信息时，可切到「全局」查看。

## 查找本机 Codex 会话

1. 打开受信任的本地项目，进入已保存的 Codex 档案，点 **查找并绑定**。已有绑定时点 **查找并更换**。
2. 按来源、线程尾号和文件修改时间辨认当前项目的根会话。最多展示 20 个候选。修改时间不能证明会话在线。找不到目标时可点 **手动选择会话文件…**，也可以按 Esc 继续手工交接。
3. 在原生窗口核对项目、档案和完整线程 ID 后确认。扩展会重新验证所选文件。取消或验证失败会保留原绑定。

查找只在点击时运行，只解析会话文件首条元数据。绑定不启动 Codex，也不授予读取权限。Claude Code 请用[手选文件](#claude-code-按需拉取)。

## Codex 按需拉取

**实验性功能，限 Windows x64 本机。** 已安装 Codex 扩展时，可以让从 Extensor 启动的 Codex 终端读取你批准的共享约定。已打开的聊天窗口继续使用手动交接。

<picture>
  <source type="image/svg+xml" srcset="media/readme/codex.svg">
  <img src="media/readme/codex.png" width="100%" alt="批准读取 v4 和 v5 后，Codex 仅回执 v4，v5 保持待核实。">
</picture>

1. **绑定线程。** 先[查找并核对当前项目的根会话](#查找本机-codex-会话)。
2. **批准读取。** 在交接清单里选择修订，生成预览，逐条确认关键变更后批准。许可只覆盖本次选中的共享内容，**15 分钟**后过期，可在接收记录中逐条撤销。
3. **拉取与回执。** 先停止其他窗口对该线程的操作，再点「启动 Codex 拉取」。完成终端提示后，请 Codex 调用 `get_context`，核实后在同一连接用 `acknowledge` 确认实际收到的版本。

在 Codex 会话详情里查看**本窗口拉取**。连接状态只说明拉取通道的情况。要核实某条约定是否收到，请查看对应版本的回执。

| 状态 | 含义与操作 |
| --- | --- |
| 已绑定 | 已保存根线程映射，本窗口没有已确认的连接。需要时可启动拉取。 |
| 已连接 | 本窗口的终端已经通过握手。仍需批准具体修订，由目标主动拉取并逐项确认。 |
| 连接中断 | 本窗口曾经连通，随后终端或通道关闭。核对是否已有回执，再决定是否重连。 |
| 状态未知 | 当前无法核实连接归属。可能是其他窗口已接管，或上一次运行留下了记录。先核对终端，再重新打开详情。 |

隐藏侧栏后已建立的连接仍然有效。再次启动时，取消确认或新连接认证失败会保留原连接。暂停接收时仍可点「停止拉取」或关闭终端来断开连接。Codex CLI 会使用自己的登录状态、网络和历史记录，拉取的内容可能发往模型。停止拉取或撤销许可都无法收回已经发出的内容。

详见[本机档案配对](src/collaboration/adapters/README.md#本机档案配对)、[授权范围](src/collaboration/adapters/README.md#接收授权)和[中断处理](src/collaboration/adapters/README.md#codex-按需拉取)。

## Claude Code 按需拉取

**实验性功能，限受信任的 Windows x64 本机工作区。** 已验证 Claude Code `2.1.358` 的[指定构建](src/collaboration/adapters/README.md#claude-code-按需拉取)，需要 Git Bash。默认查找 `~/.local/bin/claude.exe`，也可在 VS Code **用户设置**中将 `extensor.claudeExecutable` 设为实际 `claude.exe` 的绝对路径。扩展不会自动安装或降级 CLI。

1. **选择会话。** 打开已保存的 Claude Code 档案，点「选择文件并绑定」。在 `CLAUDE_CONFIG_DIR` 或默认的 `~/.claude` 下选择 `projects/<项目目录>/<会话 UUID>.jsonl`，核对当前项目和根会话。绑定只记录对应关系。
2. **批准内容。** 在所属协作组的「接收记录 → 核实与交接」中勾选修订，生成预览并逐条核对关键变更。批准后 **15 分钟**内可读取，可逐条撤权。
3. **启动拉取。** 关闭其他使用该会话的窗口，点「启动 Claude Code 拉取」，核对程序、工作区与会话后确认。若 Claude Code 提示工具授权，请先核对请求。在新终端请根会话调用 `get_context`，核实结果后在同一连接用 `acknowledge` 确认实际收到的序号。

本次启动使用临时 MCP 和 Hook 参数，不写入 Claude 配置。Claude Code 仍会使用自己的登录状态、网络和历史，获批的内容可能发往模型。子代理不能直接读取或回执，但根会话可以转述已取得的内容。「停止拉取」断开连接，无法收回已发出的正文。

其他构建、现有聊天窗口、远程工作区或无法核对调用来源时，请用[手工交接](#第一次交接)。Claude Code 压缩后仍需[手动恢复](#压缩后恢复)。

## Antigravity 与 agy CLI

**两个入口分别建档，当前均支持手工交接。** 例如桌面端负责算法设计，命令行负责后处理实现。把两份档案加入同一协作组，工具分别选择 **Antigravity** 和 **agy CLI**，按职责订阅主题。原有 Antigravity 档案保留原名、订阅与回执，不会根据日志自动改成 CLI 档案。

1. 在「共享记忆」发布新的算法输出约定。进入接收方的「接收记录 → 核实与交接」，选择修订并生成预览。
2. 核对目标工具、档案和正文，复制到对应会话。确认对方收到后，只勾选实际收到的版本。同名档案各自保留接收记录。
3. 压缩后按[手动恢复流程](#压缩后恢复)继续。未入组或已暂停时，详情会提示如何恢复接收。

用量统计、会话档案和真实聊天窗口彼此独立。Extensor 不会向这些窗口自动发送正文、替你签收或更改 Google 工具配置。[实测范围与限制](src/collaboration/adapters/README.md#antigravity-与-agy-cli-验收)列出了桌面端、命令行、ACP 和 VS Code 扩展各自的验证结果。

## 隐私与本地数据

- **按项目隔离。** 每个项目根目录对应独立的 SQLite 数据库。未受信任的工作区仍可查看统计，协作功能暂停，不会打开或创建项目协作库。
- **交接前可检查。** 扩展会清理控制字符、遮盖常见凭据，并把出站文本包在 `<extensor-context>` 中。普通文件路径可能保留，请在复制或授权前核对预览。
- **由你决定何时发送。** Extensor 不上传本地数据库、凭据或会话日志，也不会自动修改源码或 Git 状态。粘贴正文或批准拉取之前，请确认目标工具可以处理这些内容。

发现安全问题请按 [安全政策](SECURITY.md) 反馈，请勿在公开 Issue 中附上真实会话、数据库或密钥。

## 配置与开发

<details>
<summary><strong>数据目录与刷新设置</strong></summary>

在 VS Code 设置中搜索 `@ext:revcol.extensor`。目录优先使用显式配置，其次读取环境变量，最后使用默认位置。

| 来源 | 目录设置 | 环境变量 | 默认读取位置 |
| --- | --- | --- | --- |
| Antigravity | `extensor.antigravityDataDir` | `ANTIGRAVITY_APP_DATA_DIR` | `~/.gemini/antigravity` |
| agy CLI | 可独立读取 | `ANTIGRAVITY_CLI_DATA_DIR` | `~/.gemini/antigravity-cli` |
| Codex | `extensor.codexDataDir` | `CODEX_HOME` | `~/.codex/sessions` |
| Claude Code | `extensor.claudeDataDir` | `CLAUDE_CONFIG_DIR` | `~/.claude/projects` |

未设置 `ANTIGRAVITY_CLI_DATA_DIR` 时，若桌面端配置路径的末级目录名为 `antigravity`，扩展会在同级查找 `antigravity-cli`。使用其他目录名时，请显式指定 CLI 根目录。将环境变量设为空字符串会停用自动查找。关闭 `extensor.includeCli` 后不再额外扫描 CLI 目录。

Codex 和 Claude Code 配置项填写根目录，扩展会继续查找 `sessions` 和 `projects` 子目录。两者的档案绑定分别使用 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或各自的默认目录，独立于统计设置。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `extensor.usageScope` | `current` | 当前工作区，改为 `all` 查看全局 |
| `extensor.includeCli` | `true` | 纳入 agy CLI |
| `extensor.includeCodex` | `true` | 纳入 Codex |
| `extensor.includeClaude` | `true` | 纳入 Claude Code |
| `extensor.claudeExecutable` | 空 | 本机 Claude Code 拉取程序的绝对路径，仅接受用户设置 |
| `extensor.refreshIntervalMinutes` | `5` | 面板可见时的刷新间隔，可设为 1–60 分钟 |

侧栏的刷新按钮与刷新命令都会更新协作进度并强制重扫用量。连续写入日志时，文件监听会把更新合并到下一轮，两次文件触发的扫描之间至少间隔两秒。

</details>

<details>
<summary><strong>命令、存储与故障排查</strong></summary>

| 命令面板 | 命令 ID |
| --- | --- |
| Extensor: 打开协作与用量面板 | `extensor.openDashboard` |
| Extensor: 刷新协作与用量数据 | `extensor.refresh` |
| Extensor: 配置 Antigravity 数据目录 | `extensor.configureDataDirectory` |

**协作库在哪？** 打开受信任的本地项目后，扩展在数据根目录下使用 `plugin_data/extensor/collaboration/v1/<projectId>/state.sqlite`。升级已有数据库前先校验备份，备份保存在同级的 `backups/`。扫描缓存也只写入各来源的 `plugin_data/extensor/`。

- 设置了 `extensor.antigravityDataDir` 或 `ANTIGRAVITY_APP_DATA_DIR` 时，协作库跟随该目录。路径无效时会提示错误。切换目录不会搬迁原库。
- 未指定目录时，优先沿用 VS Code 分配给 Extensor 的独立存储中已有的协作库。首次使用时如存在默认 Antigravity 目录，继续使用该目录。否则使用独立存储，之后安装 Antigravity 仍能看到原有数据。
- 主库缺失或为空、但旁边有非空的 `state.sqlite-wal` 时，Extensor 会停止初始化。请保留该目录及其中的配套文件，先备份再排查。

扫描、协作或迁移失败时，打开 VS Code 的「输出 → Extensor」。诊断仅记录预设阶段、操作、错误码和可选的内部序号、耗时与计数，排除原始异常、正文、凭据和路径。

</details>

<details>
<summary><strong>本地开发、测试与打包</strong></summary>

执行 `npm ci` 后，在 VS Code 中按 F5 选择 **Run Extensor**，使用隔离的测试目录。**Run Extensor (User Data)** 会读取真实用户数据。也可以执行 `npm run build` 后运行 `code --extensionDevelopmentPath="."`。

| 命令 | 用途 |
| --- | --- |
| `npm test` | 先构建，再运行全量测试 |
| `npm run build` / `npm run watch` | 类型检查与构建，或监听源码变动 |
| `npm run typecheck` / `npm run check` | 检查 TypeScript 类型或五个构建入口的语法 |
| `node scripts/test-m04-host.mjs "<Code.exe>" --no-clipboard` | 在独立用户目录验证无用量来源时建组、刷新及未信任和空窗口不建库 |
| `npm run test:host -- "<VS Code 可执行文件路径>"` | 在隔离的 VS Code 宿主中测试 |
| `npm run test:codex -- "<Code.exe>" "<codex.exe>" --compact` | [压缩与恢复实测](src/collaboration/adapters/README.md#如何复验)，使用隔离会话和回环模拟模型 |
| `npm run test:claude -- "<Code.exe>" "<claude.exe>" "<Git bash.exe>"` | [双根会话实测](src/collaboration/adapters/README.md#claude-code-按需拉取)，核对读取、回执、子代理拒绝与撤权 |
| `npm run test:agy -- "<agy.exe>"` | [agy 1.6.4 离线身份验收](src/collaboration/adapters/README.md#antigravity-与-agy-cli-验收)，在临时目录中运行 CLI 和 ACP，使用本机模拟模型 |
| `npm run bench:collaboration` | 运行协作存储性能基准 |
| `npm run verify:real` | 读取真实本地记录，验证用量统计 |
| `npm run package` | 校验发布文件清单并构建 VSIX |
| `python3 scripts/check-vsix.py` | 检查 VSIX 文件清单、重复条目和完整性，当前目录应只有一个扩展包 |

[CI](.github/workflows/ci.yml) 覆盖 Windows 和 Ubuntu、Node.js 22 和 24、UTC 和上海时区。打包任务在含有模拟数据库、会话日志和缓存的工作区核对最终归档。

[扩展入口](src/extension.ts) 连接[侧栏](src/webview.mjs)、[用量扫描](src/worker/)和[协作控制器](src/collaboration/host/)。用量扫描和 [SQLite 存储](src/collaboration/storage/) 各自运行在独立 Worker 中。新增数据源可从 [Provider](src/providers/) 入手，调整恢复内容可查看[上下文组装](src/collaboration/context/)。

[README 插图](media/readme/) 以 SVG 为源文件。同名 PNG 用于兼容扩展详情页，修改插图时请同步导出。

</details>

## 开发路线

当前包版本为 **v0.1.0**。[变更记录](CHANGELOG.md)列出了近期改动，包括前置修订、交接复核和拉取连接管理。

**v0.2.0 的计划改动已完成，尚未发布。** 统计支持独立读取 agy CLI，保留异常来源的上次完整结果，并修正了 Codex 跨日重复通知、工作区路径和夏令时小时图。协作 Worker 现在按操作检查参数和返回类型。

已支持查找本机 Codex 根会话、查看拉取状态、逐版回执和待处理事项，并可在[已验证版本](src/collaboration/adapters/README.md#codex-原生压缩验收)上发起压缩和查看恢复提醒。Claude Code 已支持手选根会话和按需拉取。Antigravity 与 agy CLI 已分开建档，目前保留手工交接。下一步开发共享记忆全文搜索。具体顺序与验收场景见[产品开发路线图](ROADMAP.md)。各工具当前可用的入口见[能力矩阵](src/collaboration/adapters/README.md#能力矩阵)。

## 参与项目

欢迎提交 [Issue](https://github.com/RevCol9/VS2Extensor/issues) 或 Pull Request。提交前请阅读[贡献指南](CONTRIBUTING.md)，用合成数据复现问题。

Extensor 使用 [MIT 许可证](LICENSE)。Antigravity 解析模块改编自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
