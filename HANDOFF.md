# Extensor Handoff

更新时间：2026-12-12

## 项目目标

在 `D:\NIII\extensor` 开发一个开源 VS Code 扩展，产品名为 **Extensor**。第一版定位为本地 AI 编程用量管理面板，不采用 Antigravity 的 DOM/CDP 注入方案。

首期数据源：

- Antigravity 桌面端本地会话数据库
- `agy` CLI 本地用量数据（可通过设置关闭）

首期功能：

- 请求数、Token、缓存复用率、错误率
- Antigravity / `agy` CLI 来源拆分
- 最近 14 天活动图
- 模型统计
- 最近请求
- 手动刷新、自动刷新、状态栏摘要

## 目录

- 唯一开发目录：`D:\NIII\extensor`
- 原始参考仓库：`C:\Users\Lenovo\Desktop\agy-powertools`

## 已完成

- 已建立独立 VS Code 扩展骨架。
- 已创建 Activity Bar 容器和 Webview 侧栏视图。
- 已实现 `extensor.refresh`、`extensor.openDashboard`、`extensor.configureDataDirectory` 命令。
- 已实现设置项：
  - `extensor.antigravityDataDir`
  - `extensor.includeCli`
  - `extensor.refreshIntervalMinutes`
- 已实现 Antigravity 数据适配层 `src/provider.ts`。
- 已实现严格类型化的纯汇总层 `src/summary.ts`。
- 已实现共享消息和数据模型 `src/shared/types.ts`。
- 已实现 VS Code 主题适配的密集型管理面板 `src/webview.mjs`。浏览器侧内联代码继续使用 JS，并受 `tsc` 的 JS 检查约束。
- 扩展入口已迁移到 `src/extension.ts`。
- 已实现文件变更监听和可见视图定时刷新。
- 已 vendor 7 个 MIT 许可的 `agy-powertools` 数据模块。
- 已将 vendor 缓存目录从 `plugin_data/agy-powertools` 改为 `plugin_data/extensor`。
- 已添加 README、CONTRIBUTING、SECURITY、THIRD_PARTY_NOTICES、MIT LICENSE。
- 已添加 TypeScript 类型检查和 esbuild 构建流程。
- 已添加汇总层单元测试。
- 已安装 npm 开发依赖并生成 `package-lock.json`。
- 已生成 `dist/extension.cjs`。

## 已验证

```text
npm run typecheck
passed

node scripts/build.mjs
dist/extension.cjs generated

npm test
2 tests passed

npm run check
passed
```

## 尚未完成

- 尚未在 VS Code Extension Host 中实际启动验证。
- 尚未使用真实 Antigravity 数据库验证扫描结果。
- 尚未打包 VSIX。

## 建议下一步

1. 在目标目录运行：

```powershell
npm install
npm run typecheck
npm run build
npm test
```

2. 用 VS Code 打开目标目录，按 `F5` 选择 `Run Extensor`。
3. 用真实 Antigravity 数据检查：
   - 数据目录发现是否正确
   - `node:sqlite` 是否可用
   - 扫描是否阻塞扩展宿主
   - Webview CSP 是否正常
4. 如果扫描明显耗时，把 `readUsageSnapshot` 移到 Worker Thread 或子进程。
5. 添加 Codex / Claude Code 数据 Provider。
6. 使用 `npx @vscode/vsce package` 生成 VSIX。
7. 安装 VSIX 做一次真实环境冒烟验证。

## GitHub 状态

本地 Git 提交身份已配置：

- name: `revcol`
- email: `491788535@qq.com`

远程仓库为 `https://github.com/RevCol9/VS2Extensor.git`，本地 `main` 已跟踪 `origin/main`。GitHub 仓库与本地仓库均使用 SHA-1 对象格式。

## 重要约束

- 不要把 Antigravity 专用 DOM、CDP、闭包作用域注入代码移植到 Extensor。
- 不要修改用户原有聊天记录、账号或 `plugin_data/agy-powertools`。
- Extensor 的缓存必须放在 `plugin_data/extensor`。
- 首版保持纯本地，不新增网络请求。
- 对外开源时保留 `THIRD_PARTY_NOTICES.md` 和 vendor LICENSE。
