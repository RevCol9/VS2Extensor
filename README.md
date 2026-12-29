<h1 align="center">
  <img src="media/readme/hero.png" width="100%" alt="Extensor · One project. Many agents.">
</h1>

<h3 align="center">共享项目记忆，追踪 Token 用量</h3>

<p align="center">
  <img src="media/readme/compatibility.png" width="248" alt="VS Code 1.101 及以上 · VSIX 0.1.0">
  <img src="media/readme/badges.png" width="250" alt="SQLite 存储 · MIT 许可证">
</p>

<div align="center">

[快速开始](#快速开始) &nbsp;·&nbsp; [支持的工具](#支持的工具) &nbsp;·&nbsp; [历史会话](#历史会话) &nbsp;·&nbsp; [共享记忆](#共享记忆) &nbsp;·&nbsp; [用量统计](#用量统计) &nbsp;·&nbsp; [使用指南](guides/zh-CN.md)

**简体中文** · [English](README.en.md)

</div>

**Extensor** 是一款 VS Code 扩展。你可以把 Codex、Claude Code、Antigravity 和 agy CLI 的会话加入同一个协作组，从历史对话中摘录项目约定，逐一核对每个会话收到了哪一版。

![Extensor 示例项目。会话页显示后处理还有一条待确认的更新，共享记忆列出六条生效约定，统计页展示交接进度和本机用量。](media/readme/workspace.png)

<p align="center"><em>示例项目中，检测框约定已更新到 v7，后处理会话尚未确认收到。</em></p>

## 快速开始

1. **安装扩展**　在 VS Code 1.101 或更高版本中，打开「扩展 → … → 从 VSIX 安装」，选择 `extensor-0.1.0.vsix`。
2. **打开侧栏**　点击活动栏的 **Extensor**，或在命令面板执行 `Extensor: 打开协作与用量面板`。
3. **选择起点**　想接着之前的工作，打开 [历史会话](#历史会话)。想比较各项目的 Token 用量，直接打开 [统计](#用量统计)，选择「全局」，无需建组。

协作需要受信任的本地项目。多根工作区先选择一个项目。受限模式下仍可查看统计。

在设置中搜索 `@ext:revcol.extensor`，可以[分别启用或关闭协作和统计](guides/zh-CN.md#目录与刷新)。侧栏默认使用简体中文，`extensor.language` 可设为 `en` 或 `auto`。

## 支持的工具

Extensor 支持查看这四种工具的本机历史、关联会话和统计用量。Antigravity 桌面端与 agy CLI 分别读取、分别统计。

| 工具 | 历史会话 | 交接方式 |
| --- | --- | --- |
| [Codex](guides/zh-CN.md#查找本机-codex-会话) | 包括非交互命令保存的对话 | 手工交接 · [按需拉取](guides/zh-CN.md#codex-按需拉取) |
| Claude Code | 按根会话区分档案 | 手工交接 · [按需拉取](guides/zh-CN.md#claude-code-按需拉取) |
| [Antigravity 桌面端](guides/zh-CN.md#antigravity-与-agy-cli) | 需要能确认项目归属的本机文字记录 | 手工交接 |
| [agy CLI](guides/zh-CN.md#antigravity-与-agy-cli) | 独立读取命令行工具的本机文字记录 | 手工交接 |

按需拉取是[实验性功能](#数据与权限)，仅限 Windows x64 本机环境。手工交接无需模型密钥。

## 历史会话

**安装前的对话也能加入协作组。** 在 **会话 → 历史会话** 选择工具，按项目文件夹和最近活动时间找到对话。预览后点 **加入协作组**，选择已有组或新建组。

- **对话属于其他项目**　点 **跨项目预览** 并确认查看。每次跨项目入组时，再单独确认目标项目和协作组。也可以点 **打开原项目**，或在多根工作区中 **切换到此项目**。
- **旧会话需要最新约定**　入组后点 **查看待接收约定**。只要约定仍然生效，且会话订阅了对应主题，入组前发布的版本也能核对。
- **只想分享一句话**　在组内重新打开已关联的对话，选中一段文字，点 **摘录为私有草稿**。检查并确认发布后，这段内容才会进入共享记忆。

入组只建立关联，原聊天和后续消息仍然私有。遇到「暂时无法预览」，可[核对记录格式和项目归属](guides/zh-CN.md#历史会话)。

## 共享记忆

**同一个检测框，为什么两个会话算出的尺寸不同？**

在上图的项目里，Codex 把模型输出从「位置和宽高」改成了「两个角点」。Claude Code 仍按旧约定处理 `[10, 20, 40, 60]`，得到 **40 × 60**。按新约定，宽是 `40 − 10`，高是 `60 − 20`，结果应为 **30 × 40**。

1. **建立分工**　在同一个协作组里添加「模型设计」和「后处理」两个会话，填写职责，保留「接口协议」订阅。
2. **发布约定**　在 **共享记忆 → 发布更新** 选择来源「模型设计」、主题「接口协议」，业务键填 `model.box`，标题填「检测框改用 xyxy」。把计算规则和样例一起发布。

   > 模型返回 `[x1, y1, x2, y2]`。宽 = x2 − x1，高 = y2 − y1。输入 `[10, 20, 40, 60]` 时，预期宽 30、高 40。

3. **核实接收**　在 **会话 → 预览同步清单** 选择「后处理」，勾选更新。预览后复制到目标对话，确认对方收到后点 **核实已收到**。

**复制后，接收状态仍是待确认。** 接口再次变更时，选择「替代为新版本」。旧回执留在原版本，[协作时间线](guides/zh-CN.md#约定改版后)会显示每个版本的接收记录。

[压缩后恢复上下文](guides/zh-CN.md#压缩后恢复) · [换工具继续工作](guides/zh-CN.md#跨工具接续) · [导入导出约定](guides/zh-CN.md#导入导出)

## 用量统计

打开 **统计**，先选「当前工作区」或「全局」，再选时间范围。点击任意指标卡，按来源、模型、项目或日期查看明细。

| 指标 | 可以查到什么 |
| --- | --- |
| 请求数 | 各组的请求总数、成功数、失败数和占比 |
| Token 总量 | 普通输入、缓存读取、输出分别消耗了多少 Token |
| 缓存复用 | 缓存读取量占全部输入量的比例 |
| 错误率 | 失败请求数占总请求数的比例、中断关联请求数和近期失败摘要 |

一次 Codex 中断可能涉及多条失败请求。统计来自[本机日志](guides/zh-CN.md#用量统计)，无法精确归到某一份协作档案。

## 数据与权限

- **按项目隔离**　每个项目使用独立的[本机 SQLite 协作库](guides/zh-CN.md#存储与排查)。Extensor 不上传会话日志，不代理模型流量，也不会自动往聊天窗口写入内容。
- **逐次授权**　[Codex](guides/zh-CN.md#codex-按需拉取) 和 [Claude Code](guides/zh-CN.md#claude-code-按需拉取) 的实验性拉取需要受信任的 Windows x64 本机工作区。绑定后，只有从 Extensor 启动的终端能在批准后的 **15 分钟内**读取你选定的版本。
- **分享前核对**　接收工具可能把交接内容发送给模型。撤权只能阻止后续读取，无法收回已经发出的内容。

---

[使用指南](guides/zh-CN.md) · [变更记录](CHANGELOG.md) · [提交问题](https://github.com/RevCol9/VS2Extensor/issues) · [私下报告安全问题](SECURITY.md)

[MIT 许可证](LICENSE) · Antigravity 解析模块改编自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
