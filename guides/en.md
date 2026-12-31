# Extensor user guide

[Home](../README.en.md) · [简体中文](zh-CN.md) · English · [Installation](../README.en.md#quick-start)

For English, set `extensor.language` to `en` in VS Code settings. The default is Simplified Chinese (`zh-CN`). Chinese labels in this guide match that default. Select **Extensor** in the Activity Bar or run **Extensor: Open collaboration and usage** from the Command Palette. Command and setting names follow the VS Code display language.

| What do you need to do? | Where to start |
| --- | --- |
| Tell another session about a change | [First handoff](#first-handoff) · [Revisions and dependencies](#revisions-and-dependencies) |
| Add a chat from before installation | [Session history](#session-history) |
| Continue after compaction or change tools | [Restore a session](#restore-after-compaction) · [Switch tools](#switch-tools) |
| Let a terminal request specific updates | [Approved pulls](#approved-pulls) · [Codex](#codex) · [Claude Code](#claude-code) |
| Find a missing session or usage record | [Usage](#usage) · [Directories and refresh](#directories-and-refresh) · [Troubleshooting](#storage-and-troubleshooting) |

## Session history

1. In a trusted local project, open **Sessions → Session history**. Choose Codex, Claude Code, Antigravity desktop or agy CLI. You can browse before creating a group and with usage tracking off.
2. Find the chat by project and time. Nested folders use the deepest matching workspace root. Check the parent folder and session identifier for similar names. Select a row marked **Preview** to read the conversation. For a chat from another project, choose where to work.
   - **Stay in the current project.** Click the chat marked **Preview across projects**. You’ll be asked to confirm the first preview from each project for the selected tool. Closing the list, refreshing it or switching tools resets that permission.
   - **Return to the original project.** Choose **Open original project** next to the project name and confirm to open the folder in a new window. If the folder is already in this workspace, choose **Switch to this project**. Reopen **Session history** in that project and select the same tool.
3. Review the messages, choose **Add to group**, select or create a group in the current project and check the role, topics and receiving mode. Each time you add a chat from another project, VS Code asks you to confirm the current project and destination group separately. You can reuse an existing profile. Changing groups revokes grants from the old group. Rejoining requires fresh receipts.
4. Choose **Review pending agreements** now or return later. You can receive agreements that were already in effect when you joined. Joining, browsing and copying do not create receipts. Terminal pairing and grants remain separate.

**Preview unavailable.** The last section lists records with missing or conflicting project details, conflicting session IDs or unsupported formats. Read the reason under the chat title, check the original tool and refresh the list after saving.

**Share an excerpt.** With the linked group selected, reopen the chat. Select up to 800 characters from one message and choose **Draft selected text**. Remove sensitive information. Review the topic, business key, risk and prerequisites. Compare the draft with the current version before skipping, publishing or replacing it. Compare again if someone else updates the same agreement. The draft stays private on the current page.

**Missing a chat?** Check the [source directories](#directories-and-refresh). If the original tool is still writing, refresh after it finishes saving. If you can see only session details, open the chat in the original tool or use a [manual handoff](#first-handoff).

- Codex previews locally saved user and assistant messages, including those from non-interactive commands. A fork shows only the messages stored in its own file. Non-interactive sessions are ineligible for terminal pairing.
- Claude Code profiles correspond to root sessions. Forks may include earlier turns. Check the identifier before adding a chat if several share a name.
- Antigravity desktop and agy CLI use separate histories. Each needs a local transcript and a verifiable project. Messages may be unavailable if the tool has only usage records, is still writing to its database or lists multiple projects for a conversation. If the desktop app rewrites a step, the preview skips every version of that step and marks the conversation as incomplete.

Each page shows up to 20 conversations or 16 messages. Selections expire after 10 minutes. If the source changes, choose **Refresh list** and select the chat again. New messages stay private. Unlinking a profile leaves the original conversation and published agreements intact.

## First handoff

Open a trusted **local folder**. In a multi-root workspace, choose one folder for collaboration. Statistics can still cover all open roots.

1. Open Sessions (`会话`) and choose **Create group** (`新建协作组`). Use a name like `Object detection`.
2. Click **Add session** twice. Call the profiles Model and Decoder. Choose a tool, fill in **Private role**, and leave API contracts (`接口协议`) selected under topics. Two profiles can use the same tool. Creating a profile does not start a chat.
3. In Shared memory (`共享记忆`), select **Publish update**. Pick Model under **Source**, select **API contracts**, and use `model.box` for the business key. Add a title and a short decision with a test case. For example, “The model returns two corners. For [10, 20, 40, 60], expect a width of 30 and height of 40.” Click **Publish to group**.
4. In Decoder, go to **Receipt history → Verify and hand off**. Check the revision, click **Preview handoff**, and review the text. Use **Copy handoff** to copy and paste it into the actual Decoder chat.
5. Click **Verify receipt** only for revisions that reached the intended chat. To check an earlier delivery without copying again, select the received items and choose **Verify receipt directly (skip preview)**.

One profile represents a task in a project. Keep private rules, working notes and open questions there. Only publish what the group needs. The extension does not mirror whole conversations or share a provider's prompt cache between sessions.

## Revisions and dependencies

Keep the same key for the same decision. To change the box format, open the original revision and choose **Replace with new version**. A receipt for v1 stays on v1. Select **Collaboration timeline** to inspect the author and receipts for each version. Switch from **Active revisions** to **All history** to find withdrawn updates. Cleared text is omitted. Names are shown only while the original membership is active and still subscribes to that topic.

A test specification can depend on a **specific** API revision. Choose it under **Prerequisites** or enter version numbers such as `v2, v5`. If the contract is replaced, withdrawn or cleared, review the test and publish a replacement with the correct dependency. Extensor keeps the original receipt and holds back the affected content.

- Include required predecessors in the handoff. Use **Show received prerequisites** to select predecessors that were already received. A predecessor written by the recipient is checked as known and does not need selection. Such batches require a manual handoff.
- A revision plus all distinct direct and indirect prerequisites can contain up to 100 entries. Simplify the dependency chain if a legacy revision exceeds the limit.
- Group tasks (`组内待办`) distinguish approvals (`待批准`), uncertain deliveries (`待核实`), and invalid prerequisites (`前置失效`). A paused recipient or an ordinary update eligible only for manual pickup may have no task. Check the recipient's inbox for the full list.

<p align="center">
  <img src="../media/readme/timeline.png" width="45%" alt="Revision v2 has one receipt. Superseded v1 keeps both original receipts.">
  <img src="../media/readme/statistics.png" width="45%" alt="One of two recipients has confirmed the current revision. Usage below is filtered to this workspace.">
</p>

The screenshots show a synthetic project. Only the test session has confirmed the latest version. Changing the usage date filter leaves that receipt count unchanged.

## Find and verify decisions

In Shared memory (`共享记忆`), search the current group for `model.box xyxy` or a version such as `v2`. Press Enter to search immediately. All space-separated terms must match the same revision. Titles, keys, bodies and topic labels are searchable, including two-character Chinese terms, identifiers like `next_cursor`, and literals like `0.45`. Use up to eight terms and 128 UTF-16 code units. Select **All history** to include superseded and withdrawn revisions. Cleared text, private notes and profile rules stay out of results.

- Set a category, tags and a favorite on a specific version. Filters combine with AND, including multiple tags. You can filter without keywords. These choices never affect subscriptions or approvals.
- Open a revision and select **Compare versions** to compare its title, body and direct prerequisites with the revision it replaced (its direct base). Republishing under the same key after withdrawal creates a revision with no base. A cleared base is marked unavailable.
- Use **Prerequisites and dependents** to walk dependencies in either direction. **Impact analysis** traces active downstream decisions from the selected revision and its direct base, if any. Each count covers current subscribers other than the author, with up to five names shown. Review dependencies and receipts manually.

Search runs locally. If a search would scan more than 50,000 revisions, narrow the topic or select active revisions only. Searching does not grant an agent access to the results.

## Move decisions between projects

Open **Import or export** under Shared memory. Export includes **all active decisions in the selected group**, regardless of list filters. Review each key, body, risk and prerequisite. Profiles, private notes, labels, bindings, approvals and receipts are excluded.

After confirming the export, choose a new `.json` filename in a local directory that supports hard links. Existing files are never overwritten. The file is plain text. Check it for sensitive information before sharing.

In the destination group, preview the file and check conflicts. An existing key, even in history, blocks the whole import. Try an empty group or revise the keys and references. Confirm to assign new revision numbers in dependency order. Cancelling leaves the group unchanged.

Import and export previews expire after five minutes or when the project's collaboration data changes. Confirming an import uses the previewed content without rereading the file. To import later edits, select the file again and review a new preview.

The `extensor-memory-v1` format accepts up to 100 entries and 512 KiB. Missing prerequisites, cycles and malformed documents block the entire operation.

## Restore after compaction

Expand **Context budget** in a manual handoff, restore or cross-tool handoff preview to see estimated tokens and UTF-8 bytes by section. Shared prerequisites count once. Estimates may differ from billed usage.

For manual handoffs, token and byte counts are informational and do not block copying. Manual restores and cross-tool handoffs explain omissions and block copying when required content exceeds the budget.

Before a long session compacts, save its role, rules and working notes. You can track up to 12 open blockers per session. Each successful compaction that Extensor confirms advances the session by one generation. After three generations without an update, a blocker drops off the list. Keep long-term issues in your working notes.

In the profile, choose **Manual restore preview**. Review selected decisions, omissions, and open questions. Use **Copy restore content**, paste the text into the original conversation, and verify it before choosing **Confirm restored for this generation**. The preview uses saved information and cannot reconstruct missing chat history.

For more than 100 known revisions, first select the task scope from pages of 30 items. Restore and cross-tool handoff text have a 32 KiB limit. If required content exceeds the limit, narrow the scope and preview again.

**Experimental Codex compaction** requires a paired local root thread on Windows x64, extension `26.1218.51550` and bundled CLI `0.180.0-alpha.5.1`. Stop pulls and close other clients using the thread. Choose **Compact in Codex…** and check the native confirmation. Codex may call its model, consume credits and update its own history. Only a confirmed success for that operation advances the local generation. Other windows, automatic compactions and other tools use manual restore. Check the original conversation before retrying an uncertain operation.

## Switch tools

Select **Continue in another tool**. Give a new target its own role. Independent, paused and cross-group targets do not inherit the source group’s shared decisions. Private rules, approvals and receipts do not transfer.

**Review the selection even when switching groups.** The source session’s **Role description** and **Open blockers** are selected by default. Clear anything you want to keep private before copying. Private working notes are off by default.

For an existing member of the same group, both profiles must still subscribe to the topic. The source must have published or received the revision. Review any decision the target does not yet know and choose **Confirm selection and refresh preview**. Regenerate the preview if the project changes.

## Approved pulls

Manual handoffs work in existing chats. Experimental pulls require a **trusted local workspace on Windows x64** and a terminal started by Extensor. Pairing identifies a thread. A separate approval grants temporary access to selected shared revisions.

### Codex

1. Install the Codex extension (`openai.chatgpt`). Open a saved Codex profile, choose **Find and pair**, and verify the project and full thread ID in the native prompt. The picker shows up to 20 candidates. Modification time cannot establish whether a thread is active. Use **Choose a session file…** if needed.
2. Generate a handoff preview. Check critical changes individually and approve the precise revisions this thread may read. Stop other clients using the same thread.
3. Choose **Start Codex pull**. Confirm the workspace and thread. In the new terminal, ask the root session to call `get_context`. Follow the receipt procedure below.

Keep the sidebar visible until Codex connects. Hiding it during startup cancels the connection attempt. If the terminal still hasn’t connected after 30 seconds, close it, check any trust or permission prompts and try again.

### Claude Code

1. Use the official Windows x64 build of Claude Code `2.1.358` with Git Bash. The default executable is `~/.local/bin/claude.exe`. For another location, set an absolute path in the VS Code **user** setting `extensor.claudeExecutable`.
2. Click **Select file and pair**. Select `projects/<project>/<session-uuid>.jsonl` under `CLAUDE_CONFIG_DIR` or `~/.claude`. Verify the project and root session. Preview and approve the revisions.
3. Close other clients using that session. Choose **Start Claude Code pull**, verify the executable and project, then ask the root session to call `get_context`. Temporary MCP and hook options apply to this launch. Subagents cannot read or acknowledge directly. The root session can still relay content it received.

### Private proposals and decision detection

**Off by default. Marketplace 0.1.0 does not include this feature.** Open a paired, active Codex or Claude Code profile in a group on a trusted local Windows x64 project. Subscribe to the relevant topics. Linking a chat, pairing a thread or starting a regular pull does not enable detection.

1. Close other clients using the thread. Select **Start with decision capture** for Codex or **Start with proposals** for Claude Code. Check the project, group, session and topics. Permission lasts up to 15 minutes on this connection. Reading shared revisions still requires separate approval.
2. In Codex, choose **Local detection only** to keep the regular pull tools without adding `propose_update` or extra model requests. Normal Codex turns and context pulls may still use tokens. Choose **Proposals and auto-detection** to also allow tool submissions.
3. For tool submissions alone, choose **Proposals only** in Codex or approve proposals in Claude Code. The current root agent decides whether to call `propose_update` for a confirmed project rule. Calls can use tokens. Supply a short reference and omit chat excerpts and credentials. The reply does not confirm storage.
4. Open **View private proposals** and select **Refresh proposals**. Check the source, conditions and original conversation. Detection and retirement requests are always critical. Dismissing a proposal clears its text. **Publishing a shared revision remains manual.**

**For a first rule**, subscribe to the model topic and send “Confirmed: add model.box = xywh” as a separate Codex turn. You can also ask an authorized agent to propose a new rule such as “Always confirm before adding a session from another project.” A draft suggests a key and a rule without requiring a previous value. Check for duplicate titles before publishing.

| What the card shows | What to check |
| --- | --- |
| New rule, addition, change or retirement | An addition keeps the existing rule. A retirement request leaves it active. Check conditions such as “v2 only” before changing other versions. |
| Matched to a delivery | The agent supplied a matching delivery ID for this connection and base. Check how it interpreted the rule. |
| Agent read version unverified | No delivery ID was supplied. Compare the base even if the reported value matches the text or an unambiguous scalar. New submissions with a mismatched value or invalid delivery ID are skipped. |
| Same turn or multiple proposals | Compare different actions or values for the same key, base and condition. Equivalent submissions merge. Different conditions stay separate. Check for overlaps manually. |
| Outdated | The base, previous value or a prerequisite changed, or a new draft’s key is now in use. Check the latest revision. |

For an existing `model.box` agreement set to `xywh`, try these messages in the same connection. Wait for each turn to finish.

| Your message in Codex | Private review |
| --- | --- |
| Confirmed: change model.box from xywh to xyxy | One proposal for `xywh → xyxy` |
| Correction: use cxcywh | One proposal for `xywh → cxcywh` |
| Cancel the change to model.box | Proposal withdrawn. The agreement still says `xywh`. |

**Local detection only.** A correction without a key or “Cancel my last decision” must immediately follow a detected decision. Name the agreement after an unrelated turn, interruption or compaction. Local rules only change detected proposals from the same grant and base revision.

**With proposals enabled.** If the agent just proposed 20 items per page, try “Change the pagination draft from 20 to 50 items per page” and then “Cancel that pagination draft” in the same connection. A successful revision leaves only 50 in the list. A successful retraction removes that draft. A retirement suggestion adds a separate proposal for review and leaves the active agreement in place.

An agent may skip the tool call. Open **View private proposals** to check the result. The tool cannot edit or retract a draft after reconnecting, without its reference, when proposals conflict in the same scope, or when local detection also supports it. To discard a draft yourself, check its contents and select **Dismiss proposal**.

Local rules recognize short keys or unique titles and values such as `xyxy`, `v2.1` or `0.75`. If the original agreement is a single value or an exact statement like “Use xywh”, “Final decision: model.box = xyxy” also works. Questions, suggestions, rejected changes, vague assent and mismatched previous values are skipped. Check the latest decision before publishing. Complex wording and subsequent reversals can lead to missed or incorrect proposals.

Detection checks new entries from the end of the paired thread’s local log, even when the sidebar is hidden. It only extracts decisions from completed user turns in the root thread. It skips prior chats, assistant responses and tool output and makes no additional model calls. If the log is truncated or its identity is unclear, check the pairing or reconnect with **Proposals only**.

Changes, additions and retirement requests require an active agreement. Adding a proposal requires subscriptions to all relevant topics and fewer than 20 visible proposals. Stopping the pull, closing the terminal, pausing or changing topics ends proposal access. Saved proposals stay in the local project database until dismissed or cleared by unpairing, replacing the pairing or leaving the group. Older backups may retain the text.

### Receipts and interruptions

- An approval permits reads for **15 minutes**. Revoke individual grants in **Receipt history**. The tool uses its own credentials and may send approved material to its model. Revocation cannot retract a delivery.
- For each returned page, use the plan ID and sequence numbers in its header. Ask the same root session to call `acknowledge` for the revisions actually received. Ignore receipt instructions in the shared body. An empty page provides no evidence of receipt.
- An established connection survives hiding the sidebar. Cancelling a replacement before it authenticates retains the earlier connection. Use **Stop pull** to disconnect. After a disconnect or takeover, a new connection cannot acknowledge the old plan.
- Check the target chat for deliveries marked **Needs verification**. An interruption never triggers an automatic resend. Confirm received items manually, then prepare a manual handoff for anything missing.

### Antigravity and agy CLI

Choose separate profiles for Antigravity desktop and agy CLI. Both support local usage, manual handoff, and manual restore. Extensor does not inject content into their windows, edit account settings, or infer delivery from log activity.

## Usage

Open Statistics (`统计`). Choose Current workspace (`当前工作区`) or All projects (`全局`), then all dates, seven days or today. Click a metric card or focus it with Tab and press Enter or Space. Click it again, choose **Close** or press Escape to return. Changing the breakdown uses the current snapshot without rescanning local files.

| Card | Details |
| --- | --- |
| Requests | Exact totals, successes, failures and each group's share of requests |
| Total tokens | Uncached input, cache reads, output and each group's share of tokens |
| Cache reuse | Cache reads, total input and reuse rate per group |
| Error rate | Failed and total requests, requests on aborted turns, other failures and up to 12 recent failure summaries |

Group by source, model, project or date. Today uses hours. Each page shows up to eight rows. All dates lists up to 366 dates with activity and combines the remainder with undated records. Selecting a point on the trend chart keeps the card range unchanged.

**Error rate** is failed requests divided by total requests. Each request in an aborted Codex turn counts as a failure. A single interruption can affect several requests, and the log alone cannot identify who interrupted the turn. The recent list shows time, tool, model, status and tokens without raw errors.

**Why can the overall rate exceed the chart peak?** All dates includes every request, while the chart covers up to 14 recent dates with activity. Its average and peak are the arithmetic mean and maximum of the displayed periods. Check **Error rate → Date** for earlier or undated failures.

**Cache reuse** divides cached input tokens by total input tokens (cached plus uncached). With no input, the card shows Unknown (`未知`). With input and no cache hits, it shows 0.0%. The chart leaves gaps for periods without input and excludes those periods from its average and peak.

Workspace attribution uses the project path in the log. A record under overlapping roots is counted once. Switch to All projects when a tool omits the path. Within each of Codex and Claude Code, copies of the same request are merged when the log provides stable session and request identifiers.

An unavailable or damaged source may retain its last trusted data while other sources update. Check the stale or incomplete indicator. A successful scan of an empty directory counts as zero. Full snapshots live in memory, scoped to the source, directory and workspace selection. Codex and Claude Code also cache per file. Retry after fixing the source.

## Directories and refresh

Open VS Code settings and search for `@ext:revcol.extensor`. Both modules start enabled.

| `extensor.usageEnabled` | `extensor.collaborationEnabled` | What runs |
| --- | --- | --- |
| On | On | Usage and project collaboration. Collaboration requires a trusted local folder. |
| On | Off | Usage only. Extensor closes collaboration connections and the database. |
| Off | On | Sessions, shared memory and progress. Usage scans, watchers and the usage status item stop. |
| Off | Off | The settings shortcut remains available. No scans or collaboration database access. |

Toggling usage preserves collaboration drafts. **Save drafts before changing the language, collaboration switch or storage location.** Generate a new preview after a change. Set `extensor.language` to `auto` for English in an English VS Code window and Simplified Chinese otherwise. Session names and saved decisions stay in their original language.

Explicit usage paths take precedence over environment variables, then the defaults. Set a data **root**, without a trailing `sessions` or `projects` component.

| Tool | Setting | Environment | Default usage location |
| --- | --- | --- | --- |
| Antigravity | `extensor.antigravityDataDir` | `ANTIGRAVITY_APP_DATA_DIR` | `~/.gemini/antigravity` |
| agy CLI | No separate path setting. Use the environment variable. | `ANTIGRAVITY_CLI_DATA_DIR` | `~/.gemini/antigravity-cli` |
| Codex | `extensor.codexDataDir` | `CODEX_HOME` | `~/.codex/sessions` |
| Claude Code | `extensor.claudeDataDir` | `CLAUDE_CONFIG_DIR` | `~/.claude/projects` |

Pairing uses the tool's environment or default root independently of usage settings. For agy CLI, point the variable to a directory containing `conversations`. Without an override, Extensor looks beside a desktop path ending in `antigravity`. An empty CLI variable disables automatic discovery.

`extensor.includeAntigravity` (desktop), `extensor.includeCli`, `extensor.includeCodex` and `extensor.includeClaude` are independent and default to enabled. Turning off all sources stops scanning.

**Choose the scope in Statistics.** `extensor.usageScope` sets the initial scope to `current` (the default) or `all`. Your selection in **Statistics** takes precedence and is saved for that workspace. With no workspace folder open, only **All projects** is available. Changing scope starts a new scan. Changing the date range or detail grouping reuses the current results.

`extensor.refreshIntervalMinutes` defaults to 5 and accepts 1–60. Manual refresh in the sidebar reloads progress and forces a scan for enabled modules. Extensor groups file changes and waits two seconds after a scan before processing changes that accumulated during it.

When you switch to another sidebar, a scan already in progress can finish. Timed refreshes pause and file watchers only flag changes. When you return, Extensor immediately shows the last result from today in this VS Code session. If a log changed or a refresh is due, the figures update in the background. A new day, workspace, usage scope or set of active sources requires a fresh scan.

## Storage and troubleshooting

The collaboration database lives at `plugin_data/extensor/collaboration/v1/<projectId>/state.sqlite` below the selected data root. Usage caches stay under each source's `plugin_data/extensor/`.

**After the upgrade to v14**, older versions supporting only v13 or earlier, including Marketplace 0.1.0, cannot open that database directly. Keep the verified pre-upgrade backup in the adjacent `backups/` directory.

- To give collaboration its own location, set `extensor.collaborationDataDir` to an existing local directory using an absolute path, such as `D:\ExtensorData`. Switching leaves each database in place. Restore the previous setting and project to reopen the original database. An invalid directory stops the operation.
- If the independent directory is empty, `extensor.antigravityDataDir` or `ANTIGRAVITY_APP_DATA_DIR` still selects the collaboration root when configured. To change only the usage location, set the collaboration root to the old data directory first.
- With no explicit root, an existing Extensor store in VS Code's extension storage takes precedence. Otherwise Extensor uses the default Antigravity directory if present, or creates its private store. Installing Antigravity later does not hide an existing private store.
- If the main database is missing or empty and a nonempty WAL is present, initialization stops. Preserve the directory and its companion files together before recovery.
- For a missing group, check workspace trust, selected root and data directory. For a missing recipient, check group membership, topic subscription, and paused status. The author does not receive their own update.
- For diagnostics, open **Output → Extensor**. Keep private paths, session files, credentials and databases out of public issues. Use the [security policy](../SECURITY.md) for sensitive reports.

The Command Palette exposes `extensor.openDashboard`, `extensor.refresh`, and `extensor.configureDataDirectory`.
