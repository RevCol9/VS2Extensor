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
        let outcome = '';
        if (id) {
          const result = await sendCollab('collab.dismissProposal', { ...scope, id }, options);
          if (!current()) return;
          if (!result.ok || result.stateRevision !== version || typeof result.data?.dismissed !== 'boolean') {
            count.textContent = ${t('无法确认是否已清除，请刷新核对。', 'Could not confirm removal. Refresh to check.')};
            refresh.disabled = false;
            refresh.focus();
            return;
          }
          outcome = result.data.dismissed ? ${t('已拒绝并清除正文。', 'Dismissed and cleared. ')}
            : ${t('候选已变化或不可用，请重新核对。', 'The proposal changed or is unavailable. Review the current list. ')};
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
        count.textContent = outcome + (items.length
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
      const fresh = item.operation === 'create';
      const kind = fresh ? ${t('新增约定', 'New rule')} : item.operation === 'withdraw'
        ? ${t('建议废止', 'Retirement')} : item.operation === 'extend' ? ${t('补充约定', 'Addition')} : ${t('变更约定', 'Change')};
      summary.append(element('span', 'tag', kind));
      if (item.compareWithOthers) summary.append(element('span', 'tag error',
        item.sameTurn ? ${t('同回合有分歧', 'Same turn · Check differences')} : ${t('同一约定有多个提议', 'Multiple proposals')}));
      if (item.stale) summary.append(element('span', 'tag error', ${t('已过时', 'Outdated')}));
      summary.append(element('span', 'field-hint', item.subject + ' · ' + topicLabel(item.topic) + ' · ' + formatTime(item.createdAtMs)));
      const body = element('div', 'card-body');
      const required = item.requiresSeqs.map(seq => 'v' + seq).join(', ');
      if (fresh) {
        body.append(element('div', 'field-hint', ${t('这是新约定草案，业务键仅供参考。', 'New rule draft. The key is a suggestion.')}));
        if (item.similarTitle) body.append(element('div', 'banner warn',
          ${t('同一主题已有同名约定。发布前请核对是否重复。', 'A rule in this topic has the same title. Check for duplicates.')}));
      } else {
        body.append(element('div', 'field-hint', ${t('基版 v', 'Base v')} + item.baseSeq +
          (required ? ${t(' · 前置 ', ' · Requires ')} + required : '')));
        if (!item.detected) body.append(element('div', 'field-hint', item.planMatched
          ? ${t('已核对本次交付记录。', 'Matched to a delivery in this connection.')}
          : ${t('未核实 Agent 读取的版本，请对照基版。', 'Agent read version unverified. Compare the base.')}));
      }
      if (item.stale) body.append(element('div', 'banner warn', fresh
        ? ${t('已有同名约定，请核对是否重复。', 'This key is now in use. Check for duplicates.')}
        : ${t('原约定、原值或前置有变化，请重新核对。', 'The base, value or a prerequisite changed. Review again.')}));
      if (item.compareWithOthers) body.append(element('div', 'banner warn',
        ${t('请并排核对同一业务键的提议和适用条件，暂未合并。', 'Compare the proposals and conditions for this key. They remain separate.')}));
      if (item.operation === 'withdraw') body.append(element('div', 'banner warn',
        ${t('仅建议废止，原约定仍然生效时请继续遵守。', 'Retirement requested. Keep following the rule while active.')}));
      for (const [label, text, style] of [
        [${t('适用条件', 'Applies when')}, item.condition, ''],
        [${t('提案中的原值', 'Reported previous value')}, item.before, 'proposal-before'],
        [fresh ? ${t('建议约定', 'Proposed rule')} : item.operation === 'extend'
          ? ${t('建议补充', 'Proposed addition')} : ${t('提议改为', 'Proposed value')}, item.after, 'proposal-after'],
        [${t('证据引用（未核实）', 'Evidence reference (unverified)')}, item.evidence, '']
      ]) {
        if (!text) continue;
        const field = element('div', 'field');
        field.append(element('span', 'field-label', label), element('pre', 'pre-box ' + style, text));
        body.append(field);
      }
      const actions = element('div', 'btn-row');
      const compare = fresh ? [] : [revisionButton('btn-proposal-base-' + item.id, ${t('核对基版 v', 'Check base v')} + item.baseSeq,
        button => openRevisionDetail(groupId, item.baseSeq, button))];
      const reject = revisionButton('btn-dismiss-proposal-' + item.id, ${t('拒绝候选', 'Dismiss proposal')}, () => {
        const cancel = revisionButton('btn-cancel-dismiss-' + item.id, ${t('取消', 'Cancel')}, () => {
          actions.replaceChildren(...compare, reject);
          reject.focus();
        });
        actions.replaceChildren(element('div', 'field-hint', ${t('将清除候选正文，组内约定保持不变。', 'Clears the proposal text. Shared revisions stay unchanged.')}),
          revisionButton('btn-confirm-dismiss-' + item.id, ${t('确认拒绝并清除', 'Dismiss and clear')}, () => dismiss(item.id), 'secondary-button danger'), cancel);
        cancel.focus();
      });
      actions.append(...compare, reject);
      body.append(actions);
      card.append(summary, body);
      return card;
    }
`);
