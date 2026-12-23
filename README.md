# Extensor

面向本地 AI 编程 Agent 的 VS Code 侧栏扩展，提供**离线多会话受控协作**（会话管理、共享约定、上下文压缩恢复、跨工具交接）与**本地多来源用量统计**（Antigravity 桌面端、`agy` CLI、Codex、Claude Code）。

> [!NOTE]
> **能力边界声明**：统计与协作存储在本机运行。显式启动的 Codex CLI 会使用自身登录状态、网络和历史记录。Extensor **不会**向第三方聊天窗口自动注入提示词，**不会**自动修改工作区源码或 Git 状态，**不会**自动检测上下文压缩，**不会**将用量归因到单个协作会话，也**不做**“节省了多少 Token”的估算声明。

---

## 核心功能

### 1. 多会话受控协作（`会话` / `共享记忆` 标签页）
- **协作组与会话档案**：按项目隔离维护协作组、独立会话档案、每会话私有规则与工作笔记（`workNote`），以及成员主题订阅与接收模式（自动 / 仅审核 / 暂停）。
- **共享约定与版本演进**：支持发布共享约定、新版本替换、撤回及依赖追踪；区分普通约定与关键约定（`critical` 关键约定需单独审批）。
- **受控手动派发闭环**：严格采用 **生成预览 → 复制到剪贴板 → 粘贴到目标会话 → 独立手动确认接收** 流程；复制操作**永远不会**自动确认接收，并追踪逐成员缺口状态。

**前置修订**　发布时可从已加载的有效修订中选择，或在「前置修订」填写本组版本号，例如 `v2, v5`。每条最多指定 100 个不同的直接前置。替代修订时默认沿用原依赖，可修改或清空。依赖固定到具体版本，前置被替代、撤回或清除后，需要发布新的下游修订并重新核对前置。升级前的历史修订保留原有替代关系，不会自动推断依赖。

恢复、接续和拉取按前置在先的顺序组装正文。前置缺失、失效或未获本次授权时，相关结论及其下游会暂缓输出。手工交接需同时勾选所有必要前置，可点「显示已接收的前置修订」补选。依赖不会自动授予读取许可或补记回执。自动拉取只处理本次可一起交付的修订，若前置已发送或整组超出预算，请改用手工交接并逐项核对。

**接收授权**　为本机 Codex 档案完成绑定后，打开「交接清单」，为一个成员勾选修订并生成预览。在预览下方逐条确认关键变更，再点「批准读取所选 … 项」。许可只覆盖本次共享上下文，15 分钟后过期，可在「会话详情 → 接收记录」逐项撤销。接收仍需独立核实。授权不会自动发送，复制也不会创建许可。详见[授权边界](src/collaboration/adapters/README.md#接收授权)。

**按需拉取（实验性）**　在 Windows x64 本机安装 Codex 扩展后，先停止其他窗口对同一线程的操作。在已绑定的会话详情选择「启动 Codex 拉取」，核对根线程后确认。请先处理终端中的目录信任或工具访问提示。连接建立后，请 Codex 调用 `get_context` 读取已批准的更新。内容可能进入对话并发往模型。隐藏侧栏后仍可拉取和回执。选择「停止拉取」或关闭终端可断开连接，无法撤回已发出的内容。其他工具、远程环境及已打开的聊天窗口继续手动交接。详见[使用限制与中断处理](src/collaboration/adapters/README.md#codex-按需拉取)。

[双终端验收](src/collaboration/adapters/README.md#双终端验收)覆盖同一项目内两个本机 Codex 根线程，验证授权隔离、换绑失效和逐项回执。测试用本机脚本代替在线模型，实际使用时是否调用工具由用户和 Agent 决定。

**接收核实**　Codex 可在同一连接调用 `acknowledge`，提交本页计划 ID 和实际收到的修订序号。只确认部分版本时，其余版本仍待核实。进入「会话详情 → 接收记录 → 核实与交接」可逐项人工核对。写入通道、手动复制和授权都不计为接收。

### 2. 上下文压缩后恢复
- **代际与阻塞项管理**：跟踪会话代际（epoch）与未关闭阻塞项（`keep-until-closed`），在可控的 Token 与 UTF-8 字节预算内组装恢复正文；超出必需预算时以 `CONTEXT_REQUIRED_OVERFLOW` 拒绝复制，避免静默截断。
- **失效与未纳入提示**：当旧版约定失效或存在未纳入恢复正文的新版约定（待接收、待批准、暂停接收、取消订阅、已撤回、前置依赖缺失）时，提供明确且可操作的状态提示，同时严格保证未授权约定的标题与正文不泄漏至预览或剪贴板。
- **状态版本一致**：复制恢复正文与“确认本代已恢复”操作显式分离，并同步返回最新状态版本，避免连续操作产生乐观并发冲突。

### 3. 跨工具受控交接
- 支持将当前协作上下文交接到新的独立会话或已有会话。
- 共享约定仅限同组、双方仍订阅且源会话已接收或发布的有效修订。目标已接收或发布的修订默认可纳入。其余修订需对照共享记忆逐项勾选，点击「确认所选并更新预览」，核对正文后再复制。此次确认仅适用于该目标和该版预览，不写入回执或读取许可。暂停接收、独立或跨组目标不附带源组约定。
- 向已有会话接续时，生成预览、更新预览和复制前都会复核项目版本。若期间有撤回、清除正文、切组等变更，请重新生成预览。数据库校验和系统剪贴板写入无法原子提交，最后一次校验之后的变更仍可能与复制同时发生。
- 目标会话**不继承**源会话的私有规则、授权记录、接收历史或跨组约定；私有 `workNote` 默认不带出，仅在显式勾选后包含在交接正文中。

### 4. 本地用量统计面板（`统计` 标签页）
- **多来源统一汇总**：聚合 Antigravity 桌面端、`agy` CLI、Codex（`~/.codex/sessions`）和 Claude Code（`~/.claude/projects`）的请求数、Token 用量、缓存命中与错误计数。
- **多维筛选与降级容错**：支持**当前工作区 / 全局**范围切换与**全部 / 近7日 / 今日 / 单日**时段筛选；扫描局部失败时保留旧快照降级提示，并展示逐 Provider 健康状态。
- **增量扫描缓存**：对 Codex 与 Claude 会话记录维护文件时间戳缓存，避免重复解析未变更的 JSONL 文件。

### 5. 后台隔离与本地存储可靠性
- **双 Worker Thread 架构**：用量扫描（`dist/scan-worker.cjs`）与协作存储（`dist/collaboration-worker.cjs`）均运行于独立 Node.js Worker Thread 中，避免阻塞 VS Code Extension Host。
- **SQLite 隔离与容错**：协作数据按项目路径哈希绑定到独立 SQLite 数据库（WAL 模式），支持请求幂等性、档案与订阅的原子事务更新、Worker 请求超时后的自动恢复，以及多根目录工作区下的稳定根切换与校验。
- **本机 Codex 档案绑定**。在受信任的工作区打开 Codex 会话详情，选择「绑定本机会话」，在 VS Code 文件选择器中指定当前项目的 `rollout-*.jsonl`，核对项目、档案和线程 ID。支持更换、解除绑定。绑定本身不授予读取权限。见[适配范围](src/collaboration/adapters/README.md#本机档案配对)。

---

## 环境要求与安装方式

### 运行与开发要求
- **VS Code**：`1.101.0` 或更高版本
- **Node.js**：`22.13.0` 或更高版本（用于开发、测试及打包；扩展运行时依赖内置 `node:sqlite` 与 `worker_threads`）
- **默认本地数据源路径**：
  - Antigravity 桌面端：`~/.gemini/antigravity`（若存在 `agy` CLI 数据目录将默认纳入）
  - Codex：`~/.codex/sessions`
  - Claude Code：`~/.claude/projects`

### 方式一：本地构建并安装 VSIX
```bash
npm ci
npm run package
code --install-extension extensor-0.1.0.vsix
```
也可以在 VS Code 扩展视图右上角菜单中选择 **Install from VSIX...**，选中生成的 `extensor-0.1.0.vsix` 完成安装。

### 方式二：扩展开发宿主运行（F5 / CLI）
在 VS Code 中打开本项目根目录后，按 `F5` 启动 [.vscode/launch.json](.vscode/launch.json) 中预设的启动配置：
- **`Run Extensor`**：在 `.vscode-test/` 下使用隔离的沙箱用户目录和模拟 Provider 数据目录运行。
- **`Run Extensor (User Data)`**：直接读取本机真实用户数据目录进行调试。

也可在仓库根目录通过命令行启动：
```bash
npm ci
npm run build
code --extensionDevelopmentPath="."
```

---

## 快速上手与命令

安装或启动后，点击 VS Code 左侧活动栏中的 **Extensor** 图标即可打开 **协作与用量** 侧栏视图（包含 **会话**、**共享记忆**、**统计** 三个标签页），左下角状态栏也会提供快捷入口。

### 可用命令

| 命令 ID | 命令面板标题 | 说明 |
|---|---|---|
| `extensor.openDashboard` | `Extensor: 打开协作与用量面板` | 聚焦或打开 Extensor 侧栏面板 |
| `extensor.refresh` | `Extensor: 刷新协作与用量数据` | 强制重新扫描本地用量并刷新视图 |
| `extensor.configureDataDirectory` | `Extensor: 配置 Antigravity 数据目录` | 打开设置项以配置本地数据目录 |

### 标准手动协作流程
1. 在 **会话** 页创建协作组，为参与协作的 Agent 会话建立独立档案并配置订阅/接收模式。
2. 在 **共享记忆** 页发布或更新团队约定（普通或 `critical` 关键约定），在各自会话内维护私有规则或 `workNote`。
3. 发起**派发**、**恢复**（上下文压缩后）或**跨工具交接**时，先生成并核对预览正文，确认脱敏、预算与警告状态后点击复制。
4. 将剪贴板内容粘贴到目标 AI 会话中执行，随后回到面板手动**确认接收**或**确认本代已恢复**。

---

## 配置项、环境变量与本地数据目录

### 扩展配置项

| 配置键 | 类型 | 默认值 | 作用域 | 说明 |
|---|---|---|---|---|
| `extensor.antigravityDataDir` | `string` | `""` | `machine-overridable` | Antigravity 数据目录；留空时依次回退 `ANTIGRAVITY_APP_DATA_DIR` 或 `~/.gemini/antigravity` |
| `extensor.usageScope` | `"current" \| "all"` | `"current"` | `resource` | 用量统计范围：仅当前工作区或全局所有本地记录 |
| `extensor.codexDataDir` | `string` | `""` | `machine-overridable` | Codex 数据目录；留空时依次回退 `CODEX_HOME` 或 `~/.codex` |
| `extensor.includeCodex` | `boolean` | `true` | `window` | 是否纳入本地 Codex 会话用量记录 |
| `extensor.claudeDataDir` | `string` | `""` | `machine-overridable` | Claude Code 数据目录；留空时依次回退 `CLAUDE_CONFIG_DIR` 或 `~/.claude` |
| `extensor.includeClaude` | `boolean` | `true` | `window` | 是否纳入本地 Claude Code 项目会话用量记录 |
| `extensor.includeCli` | `boolean` | `true` | `window` | 当 `agy` CLI 数据目录存在时（支持 `ANTIGRAVITY_CLI_DATA_DIR` 覆盖），是否纳入其用量 |
| `extensor.refreshIntervalMinutes` | `number` | `5` | `window` | 可见面板自动刷新的周期（允许范围：`1`–`60` 分钟） |

### 本地存储布局
在选定的 Antigravity 数据目录下，Extensor 仅写入以下子目录（不会改动上游 Powertools 缓存）：
- **用量扫描缓存**：`plugin_data/extensor/`
- **项目协作数据库**：`plugin_data/extensor/collaboration/v1/<projectId>/state.sqlite`（及其备份目录 `backups/`）

---

## 隐私、安全与工作区信任边界

- **本地数据边界**　Extensor 不上传对话、凭据或 SQLite 数据库。启用拉取前，请先核实共享内容可交给目标 Codex 线程及其模型；漏洞反馈与安全原则见 [SECURITY.md](SECURITY.md)。
- **工作区信任（`untrustedWorkspaces: "limited"`）**：在未信任工作区（Restricted Mode）下，**统计** 标签页仍可查看本地用量聚合，但协作功能保持受限状态，**不会**创建、打开或写入任何项目协作数据库。在多根目录工作区中，需显式选择有效工作区根并通过路径哈希校验后才加载对应项目库。
- **剪贴板出站内容保护**：所有写入剪贴板的派发、恢复与交接文本都会经过本地净化与结构化封装：
  - 包裹在不可信引用框架（`<extensor-context ...>`）中，中和伪造结束标签与嵌套触发文本；
  - 剥离 ANSI 转义序列、双向文本（Bidi）控制字符及不可见 Unicode 标记字符；
  - 对常见本地凭据类别（如 PEM 私钥块、主流云服务与开发者平台令牌、JWT、Bearer/Basic 认证头、URL 内嵌凭据及常见键值对密钥）执行本地脱敏，同时保留无害的 UUID、SHA-256 哈希与普通文件路径；
  - 界面预览正文与最终写入剪贴板的文本逐字节一致。
- **剪贴板与数据库的非原子边界**：剪贴板写入与数据库状态更新发生在两种不同介质之间，无法跨介质原子提交；因此 Extensor 将“复制正文”与“确认接收 / 确认恢复”严格分离，确保状态推进始终由用户显式确认。

---

## 开发、测试、构建与架构概览

### 常用开发脚本

| 命令 | 用途 |
|---|---|
| `npm ci` | 按 `package-lock.json` 安装精确版本的开发依赖 |
| `npm test` | 自动触发 `pretest`（执行 `npm run build`）并运行全量 `tests/*.test.mjs` 测试 |
| `npm run build` | 执行 TypeScript 类型检查（`npm run typecheck`）并通过 esbuild 生成打包产物 |
| `npm run watch` | 监听源码变动并增量构建 `dist/` |
| `npm run typecheck` | 运行 `tsc --noEmit` 严格静态类型检查 |
| `npm run check` | 使用 `node --check` 校验扩展、扫描与协作 Worker、一次性配对子进程与 MCP 中继五个构建产物 |
| `npm run package` | 执行 `vscode:prepublish` 并通过本地锁定的 `@vscode/vsce` 打出 `.vsix` 安装包 |
| `npm run test:host -- "<VS Code 可执行文件路径>"` | 基于 `puppeteer-core` 启动真实 VS Code 沙箱环境运行宿主端到端测试（也支持环境变量 `VSCODE_EXECUTABLE_PATH`） |
| `npm run bench:collaboration` | 运行协作存储性能基准脚本 |
| `node --import tsx --test tests/agent-probe.test.mjs` | 验证合成会话识别样本。可选的隔离实机实验见[各工具能力矩阵](src/collaboration/adapters/README.md)，扩展仍使用手工交接 |
| `npm run verify:real` | 针对本机真实数据目录校验用量扫描输出 |

### 持续集成（CI）
[.github/workflows/ci.yml](.github/workflows/ci.yml) 在以下矩阵下验证每次提交与 Pull Request：
- **系统与运行时**：`ubuntu-latest` / `windows-latest` × Node.js `22` / `24`
- **时区验证**：分别在 `TZ=UTC` 与 `TZ=Asia/Shanghai` 下执行全量测试与编译产物检查
- **打包核验**：打包 VSIX 并校验必需文件完整、无 `src/`、`tests/`、`scripts/`、`node_modules/` 或 `.map` 泄漏

### 项目目录概览

```text
.
├── .github/workflows/ci.yml        # 跨平台 / 跨时区 CI 与 VSIX 内容核验
├── src/
│   ├── extension.ts                # VS Code 激活入口、命令、状态栏与视图宿主
│   ├── provider.ts / providers/    # Antigravity、agy CLI、Codex、Claude Provider 注册与解析
│   ├── model/ & summary*.ts        # 统一用量模型、分桶标准化与汇总统计
│   ├── worker/                     # 用量扫描 Worker 与刷新调度队列
│   ├── workspace/scope.ts          # 工作区范围判定与路径归属匹配
│   ├── collaboration/
│   │   ├── domain/                 # 领域类型、身份哈希、访问与订阅规则
│   │   ├── context/                # 上下文选择、预算控制与摘要生成
│   │   ├── host/                   # 协作控制器、预览管理、协议校验与出站净化
│   │   └── storage/                # SQLite 事务存储、迁移、备份与 Worker 客户端
│   ├── webview.mjs & webview/      # CSP 约束下的 Webview HTML 壳与原生 DOM 前端脚本
│   └── shared/types.ts             # Host 与 Webview 共享消息类型
├── vendor/agy-core/                # 经适配的上游 Antigravity 解析模块（MIT）
├── scripts/                        # 构建、真实宿主测试、VSIX 安装校验与基准脚本
└── tests/                          # 单元测试、集成测试与 VS Code 宿主交互测试
```

> [!TIP]
> Extension Host、Worker 与业务逻辑全部使用严格模式的 TypeScript 编写；Webview 模板与浏览器端交互脚本（`src/webview.mjs` 及 `src/webview/`）运行在带 CSP 限制的 VS Code Webview 文档中，目前采用原生 DOM JavaScript 模块组织。

---

## 贡献、致谢与许可证

- **贡献指南**：提交 Pull Request 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，确保新 Provider 输出符合 `src/summary.ts` 的规范结构，且勿提交本地数据库、会话日志或凭据。
- **第三方致谢**：Antigravity 初始解析模块适配自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（MIT 许可证），详情见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **许可证**：[MIT](LICENSE)
