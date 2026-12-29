<h1 align="center">
  <img src="media/readme/hero.png" width="100%" alt="Extensor · One project. Many agents.">
</h1>

<h3 align="center">Shared memory and token tracking for coding agents</h3>

<p align="center">
  <img src="media/readme/compatibility.png" width="248" alt="VS Code 1.101 or later · VSIX 0.1.0">
  <img src="media/readme/badges.png" width="250" alt="SQLite storage · MIT license">
</p>

<div align="center">

[Quick start](#quick-start) &nbsp;·&nbsp; [Tools](#supported-tools) &nbsp;·&nbsp; [History](#session-history) &nbsp;·&nbsp; [Shared memory](#shared-memory) &nbsp;·&nbsp; [Usage](#usage) &nbsp;·&nbsp; [User guide](guides/en.md)

[简体中文](README.md) · **English**

</div>

**Extensor** is a VS Code extension for Codex, Claude Code, Antigravity and agy CLI. Group related sessions, turn a passage from an earlier chat into a project decision, and see which revision each session received.

![A sample project in Extensor. Decoder has one pending update, Shared memory lists six active decisions, and Statistics shows handoff progress and local usage.](media/readme/workspace.en.png)

<p align="center"><em>In this sample project, Decoder has yet to confirm it received the new box format in v7.</em></p>

## Quick start

1. **Install the extension.** In VS Code 1.101 or later, open **Extensions → … → Install from VSIX** and choose `extensor-0.1.0.vsix`.
2. **Open the sidebar.** Select **Extensor** in the Activity Bar or run `Extensor: Open collaboration and usage` from the Command Palette.
3. **Switch to English.** The sidebar defaults to Simplified Chinese. In Settings, search for `@ext:revcol.extensor`. Set `extensor.language` to `en` for English or `auto` to follow VS Code. You can also [turn collaboration and usage tracking on or off independently](guides/en.md#directories-and-refresh).

To pick up earlier work, open [Session history](#session-history) in a trusted local project. In a multi-root workspace, select one project first. To compare token usage across projects, open [Statistics](#usage) and select **All projects**. It works in Restricted Mode and requires no group.

## Supported tools

All four sources support local session history, groups, manual handoffs and usage tracking. Extensor reads and counts Antigravity desktop and agy CLI separately.

| Tool | Session history | Handoff |
| --- | --- | --- |
| Codex | Includes saved non-interactive sessions | Manual · [Approved pulls](guides/en.md#codex) |
| Claude Code | Profiles are grouped by root session | Manual · [Approved pulls](guides/en.md#claude-code) |
| [Antigravity desktop](guides/en.md#antigravity-and-agy-cli) | Local transcripts with a verifiable project | Manual |
| [agy CLI](guides/en.md#antigravity-and-agy-cli) | Reads the CLI’s own local transcripts | Manual |

[Approved pulls](#data-and-permissions) are experimental and available only on local Windows x64 systems. Manual handoffs require no model API key.

## Session history

**You can add chats from before you installed Extensor.** Open **Sessions → Session history**, select a tool and find a chat by project folder and recent activity. Preview the conversation, choose **Add to group**, then select or create a group.

- **Bring in a chat from another project.** Confirm **Preview across projects**. Each time you add a chat across projects, confirm the destination project and group separately. To work in the original folder, choose **Open original project** or **Switch to this project** in a multi-root workspace.
- **Catch up on earlier decisions.** Choose **Review pending agreements** after joining. This includes active revisions for the session’s topics, even if the group published them before the session joined.
- **Share a passage.** Reopen the linked chat with its group selected. Highlight text in a message and choose **Draft selected text**. Review the draft and confirm publication to add it to shared memory.

Linking a session keeps existing and future messages private. If you see **Preview unavailable**, [check the project identity and recording format](guides/en.md#session-history).

## Shared memory

**Why do two sessions get different sizes for the same box?**

In the sample project above, Codex changed the model output from position and size to two corners. Claude Code still reads `[10, 20, 40, 60]` as a **40 × 60** box. With the new format, the width is `40 − 10` and the height is `60 − 20`, giving **30 × 40**.

1. **Assign roles.** Add Model and Decoder to the same group. Give each session a role and keep **API contracts** selected.
2. **Publish the decision.** Open **Shared memory → Publish update**. Select Model as the source and API contracts as the topic. Use `model.box` as the business key and “Switch boxes to xyxy” as the title. Publish the rule with a test case.

   > The model returns `[x1, y1, x2, y2]`. Width = x2 − x1. Height = y2 − y1. For `[10, 20, 40, 60]`, expect a width of 30 and a height of 40.

3. **Verify delivery.** Open **Sessions → Preview handoff**, select Decoder and check the update. Review the preview and copy the text into the target chat. After you confirm delivery, choose **Verify receipt**.

**Copying leaves the receipt pending.** When the API changes again, choose **Replace with new version**. Existing receipts stay with the old revision. The [collaboration timeline](guides/en.md#revisions-and-dependencies) shows who received each version.

[Restore after compaction](guides/en.md#restore-after-compaction) · [Switch tools](guides/en.md#switch-tools) · [Import and export decisions](guides/en.md#move-decisions-between-projects)

## Usage

Open **Statistics**, choose **Current workspace** or **All projects** and select a date range. Click any metric to break down the results by source, model, project or date.

| Metric | Details |
| --- | --- |
| Requests | Counts, successes, failures and each group’s share of requests |
| Total tokens | Uncached input, cache reads and output |
| Cache reuse | The share of input tokens read from cache |
| Error rate | Failed requests divided by total requests, requests tied to aborted turns and recent failure summaries |

A single aborted Codex turn can account for several failed requests. [Local logs](guides/en.md#usage) cannot reliably attribute usage to an individual session profile.

## Data and permissions

- **Project isolation.** Each project has a separate [local SQLite database](guides/en.md#storage-and-troubleshooting). Extensor does not upload session logs, proxy model traffic or insert messages into open chats.
- **Scoped access.** Experimental pulls for [Codex](guides/en.md#codex) and [Claude Code](guides/en.md#claude-code) require a trusted local Windows x64 workspace. After pairing, approve specific revisions for each handoff. Only a terminal launched by Extensor can request those revisions during the **15-minute** approval window.
- **Review before sharing.** The receiving tool may send the content to its model. Revocation stops future reads. It cannot recall content already shared.

---

[User guide](guides/en.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/RevCol9/VS2Extensor/issues) · [Report a security issue privately](SECURITY.md)

[MIT license](LICENSE) · The Antigravity parser adapts code from [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools). See [third-party notices](THIRD_PARTY_NOTICES.md).
