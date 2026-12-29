<h1 align="center">
  <img src="media/readme/hero.png" width="100%" alt="Extensor">
</h1>

<p align="center"><strong>项目约定变了，哪些 AI 编程会话还没确认？</strong></p>

<div align="center">

**简体中文** · [English](README.en.md) ｜ [快速开始](#快速开始) · [指南](guides/zh-CN.md)

</div>

**Extensor** 是一个本地优先的 VS Code 扩展。在侧栏里把接口变更和设计决定发布到共享记忆，预览要交给下一个会话的内容，再按版本核实接收。每个会话都有独立的职责、规则和工作笔记。

例如，Codex 负责的模型把检测框从 `xywh` 改成 `xyxy`。同一组坐标 `[10, 20, 40, 60]`，宽高从 `40 × 60` 变成了 `30 × 40`。负责后处理的 Claude Code 会话还需要收到这条变更。

![VS Code 实机截图。左侧的后处理会话还有一项待确认，右侧的 TypeScript 代码按新版坐标计算宽高。](media/readme/workspace.png)

在这个示例项目的[协作时间线](media/readme/timeline.png)里，测试会话已确认 v2，后处理会话只确认过 v1。**回执说明收到了哪一版，代码是否改对仍要靠测试验证。**

## 快速开始

使用 **VS Code 1.101 或更高版本**。在扩展视图中搜索 `@id:revcol.extensor`，或通过 **… → 从 VSIX 安装** 选择本地安装包。

从源码安装需要 **Node.js 22.13+**、npm 和可用的 `code` 命令。

```bash
git clone https://github.com/RevCol9/VS2Extensor.git
cd VS2Extensor
npm ci
npm run package
code --install-extension extensor-0.1.0.vsix
```

打开受信任的本地项目，点击活动栏的 **Extensor**，或执行命令 `Extensor: 打开协作与用量面板`。多根工作区先选择一个项目。手工交接无需模型密钥，也无需安装 Antigravity。

默认同时开启协作和用量。在设置中搜索 `@ext:revcol.extensor`，只做交接可关闭 `extensor.usageEnabled`，只看统计可关闭 `extensor.collaborationEnabled`。侧栏默认简体中文，`extensor.language` 可选英文或跟随 VS Code。[选择来源、协作目录和界面语言](guides/zh-CN.md#目录与刷新)

### 试一次交接

1. **分工。** 在「会话」新建协作组，添加「模型设计」和「后处理」两个会话，填写各自的职责。两者可以用同一个工具。保留「接口协议」订阅。
2. **发布。** 在「共享记忆 → 发布更新」里选择代表「模型设计」发布。主题选「接口协议」，业务键填 `model.box`，标题填「检测框改用 xyxy」。将下面的文字粘贴到「变更正文与依据」，点击「发布到协作组」。

   ```text
   模型输出 [x1, y1, x2, y2]。
   宽 = x2 - x1，高 = y2 - y1。
   输入 [10, 20, 40, 60]，预期宽 30、高 40。
   ```

3. **交接。** 在「会话 → 预览同步清单」选择「后处理」，勾选这条更新。生成预览、检查正文，再复制到目标对话。
4. **核实。** 确认目标对话实际收到后，点击「核实已收到」。复制本身不会产生回执。

在新组里，第一条更新会显示为 v1。下次格式变更时，打开原约定，选「替代为新版本」。原有回执留在旧版，依赖旧版的约定会被标为[前置失效](guides/zh-CN.md#待处理事项)。

## 哪些工具可以一起用

四个来源都支持手工交接、压缩后手动恢复和本机用量统计。同一工具的多个会话可以分别建档。

| 工具 | 接入方式 |
| --- | --- |
| Codex | 可[查找并绑定根线程](guides/zh-CN.md#codex-按需拉取)，实验性支持授权拉取和[显式压缩](guides/zh-CN.md#从-extensor-发起一次-codex-压缩) |
| Claude Code | 可[选择根会话文件](guides/zh-CN.md#claude-code-按需拉取)，实验性支持授权拉取 |
| Antigravity 桌面端、agy CLI | [分别建档，手工交接](guides/zh-CN.md#antigravity-与-agy-cli)。两边的订阅和回执互相独立 |

主动拉取限[已验证的 Windows x64 本地环境](src/collaboration/adapters/README.md#能力矩阵)。你选定修订并批准后，从 Extensor 启动的终端可在 **15 分钟内**读取这些内容。绑定本身不授予读取权。已有聊天窗口仍用手工交接。

## 日常工作

- **接口协议变了**　[搜索关键词、比较版本并查看下游影响](guides/zh-CN.md#检索与核对)，找出依赖新版或其直接基版的现行约定和待核实的会话。
- **对话压缩了**　用[手动恢复预览](guides/zh-CN.md#压缩后恢复)找回已保存的职责、有效约定和未解决问题。扩展无法恢复未记录的聊天内容。
- **准备换工具**　用[跨工具接续](guides/zh-CN.md#跨工具接续)为目标会话准备上下文。私有工作笔记默认不带出，新建目标需要单独填写职责。
- **只想查用量**　直接进入[统计](media/readme/statistics.png)，按工作区或全局查看请求、Token、缓存复用和错误率。无需建组。数据来自[本机日志](guides/zh-CN.md#用量统计)，无法精确归到某份会话档案。

## 数据与权限

项目协作库使用本机 SQLite，缓存只写入各数据根下的 `plugin_data/extensor/`。未受信任的工作区仍可查看统计，协作库不会打开或创建。[目录设置与排查](guides/zh-CN.md#存储与排查)

Extensor 不代理模型流量，也不会向打开的聊天窗口注入内容。复制或授权前请检查预览。目标工具可能将内容发送给模型，撤权只能阻止后续读取。敏感问题请按[安全政策](SECURITY.md)私下报告。

## 参与开发

欢迎提交 [Pull Request](https://github.com/RevCol9/VS2Extensor/pulls)，一起改进 Extensor。

[贡献指南](CONTRIBUTING.md) · [提交问题](https://github.com/RevCol9/VS2Extensor/issues) · [持续集成](https://github.com/RevCol9/VS2Extensor/actions/workflows/ci.yml) · [变更记录](CHANGELOG.md)

[MIT 许可证](LICENSE) · Antigravity 解析模块改编自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)，详见 [第三方声明](THIRD_PARTY_NOTICES.md)。
