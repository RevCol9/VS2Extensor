<h1 align="center">
  <img src="media/readme/hero.png" width="100%" alt="Extensor">
</h1>

<p align="center"><strong>Which AI coding sessions have confirmed the latest change?</strong></p>

<div align="center">

[简体中文](README.md) · **English** | [Quick start](#quick-start) · [Guide](guides/en.md)

</div>

**Extensor** is a VS Code sidebar for sharing project decisions across AI coding sessions. Publish a change locally, preview what the next session will see, and track receipts by revision. Each session keeps its own role, rules, and working notes.

For example, you use Codex to change a model’s bounding box format from `xywh` to `xyxy`. The same `[10, 20, 40, 60]` now describes a **30 × 40** box instead of a **40 × 60** box. The Claude Code session writing the decoder needs that update.

![VS Code showing a pending handoff in the Extensor sidebar next to the decoder for the new box format.](media/readme/workspace.png)

The [revision timeline](media/readme/timeline.png) for this sample project shows that the test session received v2. The decoder session has only confirmed v1. A receipt tells you who got the change. Tests tell you whether the code implements it correctly.

## Quick start

Use **VS Code 1.101 or later**. Search for `@id:revcol.extensor` in the Extensions view, or choose **… → Install from VSIX** to install a local package.

Building from source requires **Node.js 22.13+**, npm, and the `code` command on your path.

```bash
git clone https://github.com/RevCol9/VS2Extensor.git
cd VS2Extensor
npm ci
npm run package
code --install-extension extensor-0.1.0.vsix
```

Open a trusted local folder and click **Extensor** in the Activity Bar. Pick a project first in a multi-root workspace. Manual handoffs work without a model API key or an Antigravity installation.

For English, search settings for `@ext:revcol.extensor` and set `extensor.language` to `en`. The sidebar defaults to Simplified Chinese. For handoffs only, turn off `extensor.usageEnabled`. For usage only, turn off `extensor.collaborationEnabled`. [Choose sources, storage and language](guides/en.md#directories-and-refresh)

### Try a handoff

1. **Assign roles.** In Sessions, choose **Create group** and add a Model session and a Decoder session. They can use the same tool. Give each a role and keep **API contracts** selected.
2. **Publish.** Go to **Shared memory → Publish update**. Choose Model as the source and API contracts as the topic. Enter `model.box` as the business key and “Switch boxes to xyxy” as the title. Paste the following into **Change and rationale** and click **Publish to group**.

   ```text
   The model returns [x1, y1, x2, y2].
   Width = x2 - x1. Height = y2 - y1.
   [10, 20, 40, 60] should give 30 × 40.
   ```

3. **Hand off.** Open **Sessions → Preview handoff**, select Decoder, and check the update. Generate the preview, review it, and paste the text into the target conversation.
4. **Confirm.** Click **Verify receipt** only after the target actually receives it. Copying the text leaves the receipt pending.

The first update in a new group is v1. When the contract changes, open the original decision and choose **Replace with new version**. Existing receipts stay with the old version. Decisions that depend on it are [flagged for review](guides/en.md#revisions-and-dependencies).

## Tool support

All four sources support manual handoffs, manual restore after compaction, and local usage tracking. You can create multiple profiles for the same tool.

| Tool | Integration |
| --- | --- |
| Codex | [Pair a root thread](guides/en.md#codex) for experimental approved pulls and [explicit compaction](guides/en.md#restore-after-compaction). |
| Claude Code | [Select a root session file](guides/en.md#claude-code) for experimental approved pulls. |
| Antigravity desktop and agy CLI | [Use separate profiles and manual handoffs](guides/en.md#antigravity-and-agy-cli). Subscriptions and receipts stay separate. |

Pulls require a [verified local Windows x64 setup](src/collaboration/adapters/README.md#能力矩阵). After you approve a set of revisions, a terminal launched by Extensor has **15 minutes** to request them. Pairing alone grants no access. Use a manual handoff for an existing chat window.

## During development

- **When an API changes**, [search decisions, compare versions and trace dependencies](guides/en.md#find-and-verify-decisions) to find active decisions that depend on the new revision or the one it replaced, along with sessions to follow up with.
- **After compaction**, [preview a restore](guides/en.md#restore-after-compaction) with saved responsibilities, current decisions, and open questions. Unrecorded chat history cannot be recovered.
- **When switching tools**, [prepare context for the new session](guides/en.md#switch-tools). Private working notes stay out by default. Give a new target its own role.
- **For usage alone**, open [Statistics](media/readme/statistics.png) (`统计`) without creating a group. Compare requests, tokens, cache reuse, and errors across the workspace or all projects. [Local logs](guides/en.md#usage) cannot reliably attribute usage to an individual collaboration profile.

## Data and permissions

Extensor stores one local SQLite database per project. It writes caches only under `plugin_data/extensor/` in each data root. Restricted workspaces can show usage without opening or creating a collaboration database. See [storage and troubleshooting](guides/en.md#storage-and-troubleshooting).

Extensor does not proxy model traffic or inject text into open chat windows. Check the preview before copying or granting access. The receiving tool may send shared text to its model. Revocation stops future reads and cannot recall delivered text. Report sensitive issues privately via the [security policy](SECURITY.md).

## Contributing

[Pull requests](https://github.com/RevCol9/VS2Extensor/pulls) are welcome.

[Contributing guide](CONTRIBUTING.md) · [Issues](https://github.com/RevCol9/VS2Extensor/issues) · [CI](https://github.com/RevCol9/VS2Extensor/actions/workflows/ci.yml) · [Changelog](CHANGELOG.md)

[MIT license](LICENSE) · The Antigravity parser adapts code from [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools). See [third-party notices](THIRD_PARTY_NOTICES.md).
