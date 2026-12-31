# Security

Extensor reads local usage records and stores collaboration data in a database per project. Keep session logs, database files, credentials and API keys on the local machine.

Session history is available only in trusted local projects. Selecting a tool lets Extensor inspect its local history. Linking a conversation stores a source fingerprint in the project database. Messages stay private unless you select and publish an excerpt. Review the entire draft for secrets before sharing. Unlinking a conversation leaves published revisions intact.

Review the preview before copying text or granting a tool access. Approved pulls in Codex and Claude Code can place selected shared revisions in the target conversation and send them to its model. Binding a session does not grant access. Revoking permission stops future reads and cannot recall delivered content.

Private proposals require separate approval for a specific Codex or Claude Code root session. The proposal tool can submit unverified text for local review for up to 15 minutes. It cannot read the review queue or publish revisions. Keep secrets out of proposals. Local database backups may retain dismissed text.

Draft rules can be proposed without a context pull. For existing rules, Extensor checks the previous value and, if supplied, the delivery ID against the current connection and revision. A matching value alone cannot establish which version the agent saw. The proposal stores a delivery match flag. Codex may also store a scoped hash to flag disagreements in the same turn. Neither check establishes who made the decision or whether it was followed. A retirement request has no effect on the published rule.

Codex decision detection is an additional opt-in for a paired local root thread. While connected, Extensor checks new log entries even when the sidebar is hidden. Close other clients using this thread first. Local rules extract short changes from completed user turns and save candidate fields and a hashed source reference in the project database. Detection makes no model calls. Selecting **Local detection only** disables the proposal tool. Corrections and withdrawals target detected proposals from the current grant and base revision. A hashed grant reference scopes these updates. The log alone cannot prove who wrote a message. Review candidates against the latest decision before sharing. Stop the pull or close the terminal to end access.

If you discover a security issue, open a private GitHub security advisory for the repository. Do not include real credentials or private conversation content in a public issue.
