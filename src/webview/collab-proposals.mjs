import { localizedScript } from './localized-script.mjs';

export const collabProposalsScript = localizedScript(t => `
    // The page stores only the scope. Recheck it on every visit, including a restored window.
    function renderProposalsPage(page, focusHeading) {
      const { sessionId, membershipId, version } = page;
      const scope = { sessionId, membershipId };
      const options = { expectedStateRevision: version };
      const banner = element('div', 'banner');
      const actions = element('div', 'row-head');
      const count = element('span', 'section-title');
      count.setAttribute('role', 'status');
      const refresh = revisionButton('btn-refresh-proposals', ${t('刷新候选', 'Refresh proposals')}, () => load(), 'link-button');
      actions.append(count, refresh);
      banner.append(element('div', 'banner-title', page.groupName + ' · ' + page.name + ' #' + shortId(sessionId)),
        element('div', 'field-hint', (page.agent === 'Codex' ? 'Codex' : 'Claude Code') + ' · ' +
          ${t('仅自己可见，尚未发布。变更和证据均未经核实，请对照原始记录核对。', 'Private and unpublished. Changes and evidence are unverified. Check the original record.')}));
      const list = element('div', 'content');
      list.id = 'private-proposals';
      collabMain.append(pageHeader(${t('私有候选', 'Private proposals')}, focusHeading), banner, actions, list);

      const current = () => list.isConnected && state.stack.at(-1)?.page === page &&
        page.groupId === state.activeGroupId && version === state.stateRevision;

      async function load(id) {
        if (!current() || refresh.disabled) return;
        if (state.notice?.sessionId === sessionId) setNotice(null);
        refresh.disabled = true;
        list.replaceChildren();
        count.textContent = id ? ${t('正在清除候选…', 'Clearing proposal…')} : ${t('正在读取候选…', 'Loading proposals…')};
        if (id) {
          const result = await sendCollab('collab.dismissProposal', { ...scope, id }, options);
          if (!current()) return;
          if (!result.ok || result.stateRevision !== version || result.data?.dismissed !== true) {
            count.textContent = ${t('无法确认是否已清除，请刷新核对。', 'Could not confirm removal. Refresh to check.')};
            refresh.disabled = false;
            refresh.focus();
            return;
          }
        }
        const res = await sendCollab('collab.listProposals', scope, options);
        if (!current()) return;
        refresh.disabled = false;
        if (id) refresh.focus();
        if (!res.ok || res.stateRevision !== version || !Array.isArray(res.data?.proposals)) {
          count.textContent = ${t('候选不可用，请重新打开会话核对。', 'Proposals unavailable. Reopen the session to check.')};
          return;
        }
        const items = res.data.proposals;
        count.textContent = (id ? ${t('已拒绝并清除正文。', 'Dismissed and cleared. ')} : '') + (items.length
          ? ${t('待核对 ', 'Awaiting review · ')} + items.length : ${t('暂无待核对候选', 'No proposals to review')});
        if (items.length === 20) {
          list.append(element('div', 'field-hint',
            ${t('已显示 20 条。请先核对并清理旧候选，再提交新的变更。', 'Showing 20 proposals. Review and clear older proposals before submitting changes.')}));
        }
        for (const item of items) list.append(proposalCard(page.groupId, item, load));
      }
      void load();
    }

    function proposalCard(groupId, item, dismiss) {
      const card = element('details', 'card proposal');
      const summary = element('summary');
      summary.append(element('span', 'row-title', item.title), element('span', 'tag', item.detected === true
        ? ${t('自动识别', 'Detected from user turn')} : ${t('根会话提案', 'Root proposal')}));
      if (item.risk === 'critical') summary.append(element('span', 'tag critical', ${t('关键变更', 'Critical change')}));
      if (item.stale) summary.append(element('span', 'tag error', ${t('已过时', 'Outdated')}));
      summary.append(element('span', 'field-hint', item.subject + ' · ' + topicLabel(item.topic) + ' · ' + formatTime(item.createdAtMs)));
      const body = element('div', 'card-body');
      const required = item.requiresSeqs.map(seq => 'v' + seq).join(', ');
      body.append(element('div', 'field-hint', ${t('基版 v', 'Base v')} + item.baseSeq +
        (required ? ${t(' · 前置 ', ' · Requires ')} + required : '')));
      if (item.stale) body.append(element('div', 'banner warn',
        ${t('原约定或前置已更新，请按最新版本重新核对。', 'The base or a prerequisite changed. Check the latest version.')}));
      for (const [label, text, style] of [
        [${t('提案中的原值', 'Reported previous value')}, item.before, 'proposal-before'],
        [${t('提议改为', 'Proposed value')}, item.after, 'proposal-after'],
        [${t('证据引用（未核实）', 'Evidence reference (unverified)')}, item.evidence, '']
      ]) {
        const field = element('div', 'field');
        field.append(element('span', 'field-label', label), element('pre', 'pre-box ' + style, text));
        body.append(field);
      }
      const actions = element('div', 'btn-row');
      const compare = revisionButton('btn-proposal-base-' + item.id, ${t('核对基版 v', 'Check base v')} + item.baseSeq,
        button => openRevisionDetail(groupId, item.baseSeq, button));
      const reject = revisionButton('btn-dismiss-proposal-' + item.id, ${t('拒绝候选', 'Dismiss proposal')}, () => {
        const cancel = revisionButton('btn-cancel-dismiss-' + item.id, ${t('取消', 'Cancel')}, () => {
          actions.replaceChildren(compare, reject);
          reject.focus();
        });
        actions.replaceChildren(element('div', 'field-hint', ${t('将清除候选正文，组内约定保持不变。', 'Clears the proposal text. Shared revisions stay unchanged.')}),
          revisionButton('btn-confirm-dismiss-' + item.id, ${t('确认拒绝并清除', 'Dismiss and clear')}, () => dismiss(item.id), 'secondary-button danger'), cancel);
        cancel.focus();
      });
      actions.append(compare, reject);
      body.append(actions);
      card.append(summary, body);
      return card;
    }
`);
