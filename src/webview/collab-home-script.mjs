import { collabLabelsScript } from './collab-labels.mjs';
import { localizedScript } from './localized-script.mjs';

export const collabHomeScript = localizedScript((t, english) => `
    ${collabLabelsScript(english)}

    function sessionIdentity(agent, name, role, detail) {
      const icon = element('span', 'tool-mark');
      icon.setAttribute('aria-hidden', 'true');
      icon.setAttribute('data-tool', agent);
      const text = element('span', 'session-info');
      const head = element('span', 'row-head');
      head.append(element('span', 'row-title', name), detail);
      const meta = element('span', 'session-role', agent + (role ? ' · ' + role : ''));
      text.append(head, meta);
      return [icon, text];
    }

    function renderSessionsHome() {
      const history = revisionButton('btn-open-history', ${t('历史会话', 'Session history')},
        button => pushPage({ kind: 'history' }, button), 'link-button history-shortcut');
      if (!state.activeGroup) {
        const card = element('section', 'section start-panel');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', ${t('尚未创建协作组', 'No groups yet')}),
          element('p', 'empty-copy', ${t('为同一个项目的会话建组，分享约定并核对接收进度。手工交接无需模型密钥。', 'Group sessions to share project decisions and track receipts. Manual handoffs work without an API key.')})
        );
        const actions = element('div', 'empty-actions');
        const createGroupBtn = element('button', 'primary-button', ${t('新建协作组', 'Create group')});
        createGroupBtn.id = 'btn-empty-create-group';
        createGroupBtn.type = 'button';
        createGroupBtn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, createGroupBtn));
        const createSessionBtn = element('button', 'secondary-button', ${t('添加独立会话', 'Add independent session')});
        createSessionBtn.id = 'btn-empty-create-session';
        createSessionBtn.type = 'button';
        createSessionBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, createSessionBtn));
        const viewStatsBtn = element('button', 'link-button usage-only', ${t('查看用量统计 →', 'View usage →')});
        viewStatsBtn.id = 'btn-empty-view-stats';
        viewStatsBtn.type = 'button';
        viewStatsBtn.addEventListener('click', () => switchTab('stats'));
        actions.append(createGroupBtn, createSessionBtn);
        empty.append(actions);
        const previous = element('div', 'start-history');
        previous.append(history, element('p', 'empty-copy', ${t('按工具和项目查找以前的对话，预览后再决定是否入组。', 'Find a conversation by tool and project. Preview it before adding it to a group.')}));
        card.append(empty, previous);
        collabMain.append(card, viewStatsBtn);
      } else {
        const overview = state.activeGroup;
        const counts = overview.counts;
        const pendingActionable = counts.approval + counts.ready;
        const latestActive = overview.recentRevisions.find(rev => rev.status === 'active');

        const hero = element('section', 'card handoff-summary');
        const heroBody = element('div', 'card-body');
        const heroHead = element('div', 'row-head');
        const summaryHeading = element('div', 'row-head');
        summaryHeading.append(element('span', 'summary-label', latestActive ? ${t('最近生效的约定', 'Latest active decision')} : ${t('交接概览', 'Handoff overview')}),
          revisionButton('btn-open-pending', ${t('组内待办', 'Group tasks')},
            button => pushPage({ kind: 'pending', groupId: overview.group.id }, button), 'link-button'));
        heroBody.append(summaryHeading);
        heroHead.append(
          element('div', 'row-title', latestActive?.title ||
            (overview.activeRevisionCount ? ${t('仍有 ', 'Remaining · ')} + countWithUnit(overview.activeRevisionCount, ${t(' 条生效更新', ' active update')}) : ${t('当前组尚无生效更新', 'No active updates in this group')})),
          element('span', 'version' + (latestActive?.risk === 'critical' ? ' critical' : ''), latestActive ? 'v' + latestActive.seq : '')
        );
        const summaryParts = [];
        if (counts.approval > 0) summaryParts.push(counts.approval + ${t(' 项待确认', ' to confirm')});
        if (counts.ready > 0) summaryParts.push(counts.ready + ${t(' 项可手工领取', ' ready for handoff')});
        if (counts.blocked) summaryParts.push(counts.blocked + ${t(' 项前置失效', ' blocked by prerequisites')});
        if (counts.paused > 0) summaryParts.push(counts.paused + ${t(' 项已暂停', ' paused')});
        if (summaryParts.length === 0 && counts.total > 0) summaryParts.push(${t('当前无待收项', 'Nothing pending')});
        heroBody.append(heroHead);
        if (summaryParts.length) {
          heroBody.append(element('div', 'receipt-summary' + (counts.blocked ? ' blocked' : pendingActionable ? ' pending' : ''),
            ${t('全组 · ', 'Group · ')} + summaryParts.join(' · ')));
        }
        if (!overview.activeRevisionCount && !counts.total) {
          const hint = overview.memberCount < 2
            ? ${t('先添加两个会话并选择订阅主题，一个发布更新，另一个接收。', 'Add two sessions and select their topics. One can publish an update for the other to receive.')}
            : ${t('发布一条更新，选择接收会话并预览交接。复制后请核实接收情况，再手工签收。', 'Publish an update, choose a recipient and preview the handoff. Confirm receipt only after verifying delivery.')};
          heroBody.append(element('p', 'empty-copy', hint));
        }

        const heroActions = element('div', 'btn-row summary-actions');
        if (pendingActionable > 0) {
          const syncBtn = element('button', 'primary-button', ${t('预览同步清单 · ', 'Preview handoff · ')} + pendingActionable + ${t(' 项', ' pending')});
          syncBtn.id = 'btn-open-sync';
          syncBtn.type = 'button';
          syncBtn.addEventListener('click', () => pushPage({ kind: 'syncChecklist', groupId: overview.group.id }, syncBtn));
          heroActions.append(syncBtn);
        }
        const pubBtn = element('button', pendingActionable > 0 ? 'secondary-button' : 'primary-button', ${t('发布更新', 'Publish update')});
        pubBtn.id = 'btn-hero-publish';
        pubBtn.type = 'button';
        pubBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: overview.group.id }, pubBtn));
        heroActions.append(pubBtn);
        heroBody.append(heroActions);
        hero.append(heroBody);
        collabMain.append(hero);

        const membersSec = section(${t('组内会话', 'Group sessions')}, countWithUnit(overview.memberCount, ${t(' 个成员', ' member')}));
        membersSec.classList.add('home-list');
        const addBtn = element('button', 'link-button', ${t('+ 添加会话', '+ Add session')});
        addBtn.id = 'btn-add-member';
        addBtn.type = 'button';
        addBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: overview.group.id }, addBtn));
        const addActions = element('div', 'session-actions');
        addActions.append(history, addBtn);
        membersSec.firstChild.append(addActions);

        const nameCounts = new Map();
        for (const member of overview.members) {
          nameCounts.set(member.name, (nameCounts.get(member.name) || 0) + 1);
        }

        const list = element('div', 'row-list');
        if (overview.members.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', ${t('组内还没有会话。可新建会话档案或将独立会话加入本组。', 'Add a session or move an independent session to this group.')}));
          list.append(emptyNote);
        } else {
          for (const member of overview.members) {
            const row = element('button', 'list-row session-row');
            row.id = 'member-row-' + member.membershipId;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(member.sessionId, row));
            const displayName = (nameCounts.get(member.name) || 0) > 1
              ? member.name + ' #' + shortId(member.sessionId)
              : member.name;
            const stateBits = [];
            if (member.mode === 'paused') stateBits.push(${t('暂停接收', 'Paused')});
            else {
              if (member.counts.approval > 0) stateBits.push(member.counts.approval + ${t(' 待确认', ' to confirm')});
              if (member.counts.ready > 0) stateBits.push(member.counts.ready + ${t(' 可领取', ' ready')});
              if (member.counts.blocked) stateBits.push(member.counts.blocked + ${t(' 前置失效', ' blocked')});
              if (stateBits.length === 0) stateBits.push(${t('暂无待收', 'Nothing pending')});
            }
            if (member.hasGap) stateBits.push(${t('存在更早缺口', 'Earlier gaps')});
            const status = member.mode === 'paused' ? '' : member.counts.blocked || member.hasGap ? ' blocked'
              : member.counts.approval || member.counts.ready ? ' pending' : '';
            row.append(...sessionIdentity(member.agent, displayName, member.role,
              element('span', 'session-state' + status, stateBits.join(' · '))));
            list.append(row);
          }
        }
        membersSec.append(list);
        if (overview.nextMemberCursor) {
          const moreWrap = element('div', 'card-body');
          moreWrap.append(memberPageButton(overview));
          membersSec.append(moreWrap);
        }
        collabMain.append(membersSec);

        const recentSec = section(${t('最近变更', 'Recent changes')}, '');
        recentSec.classList.add('home-list');
        const allBtn = element('button', 'link-button', ${t('全部', 'All')});
        allBtn.type = 'button';
        allBtn.addEventListener('click', () => switchTab('memory'));
        recentSec.firstChild.append(allBtn);
        const revList = element('div', 'row-list');
        if (overview.recentRevisions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', ${t('暂无发布记录。', 'No updates yet.')}));
          revList.append(emptyNote);
        } else {
          for (const rev of overview.recentRevisions) {
            const row = element('button', 'list-row');
            row.id = 'recent-rev-' + rev.seq;
            row.type = 'button';
            row.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.seq, row));
            appendRevisionSummary(row, rev);
            revList.append(row);
          }
        }
        recentSec.append(revList);
        collabMain.append(recentSec);
      }

      if (state.independentSessions.length > 0 || state.activeGroup) {
        const indSec = section(${t('独立会话', 'Independent sessions')}, (state.nextIndependentCursor ? ${t('已加载 ', 'Loaded · ')} : '') + countWithUnit(state.independentSessions.length, ${t(' 个', ' session')}));
        indSec.classList.add('home-list');
        const addInd = element('button', 'link-button', ${t('+ 独立档案', '+ Independent session')});
        addInd.id = 'btn-add-independent';
        addInd.type = 'button';
        addInd.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, addInd));
        indSec.firstChild.append(addInd);
        const list = element('div', 'row-list');
        if (state.independentSessions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', ${t('暂无独立会话。独立会话仅维护私有进度，入组前不接收组内变更。', 'Independent sessions keep private notes and receive group updates only after joining a group.')}));
          list.append(emptyNote);
        } else {
          for (const sess of state.independentSessions) {
            const row = element('button', 'list-row session-row');
            row.id = 'ind-session-' + sess.id;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(sess.id, row));
            row.append(...sessionIdentity(sess.agent, sess.name + ' #' + shortId(sess.id), sess.role,
              element('span', 'session-state', ${t('未入组', 'Independent')})));
            list.append(row);
          }
        }
        indSec.append(list);
        if (state.nextIndependentCursor) {
          const moreWrap = element('div', 'card-body');
          moreWrap.append(independentPageButton());
          indSec.append(moreWrap);
        }
        collabMain.append(indSec);
      }
    }

    const pendingKinds = { all: ${t('全部', 'All')}, approval: ${t('待批准', 'Awaiting approval')}, verify: ${t('待核实', 'Needs verification')}, blocked: ${t('前置失效', 'Invalid prerequisite')} };
    const pendingReasons = {
      unavailable: ${t('前置不可用', 'Prerequisite unavailable')}, overflow: ${t('前置超限', 'Too many prerequisites')}, handedOff: ${t('已交给通道', 'Handed off')},
      unknown: ${t('发送结果未知', 'Delivery unknown')}, failed: ${t('发送失败', 'Delivery failed')}
    };

    function invalidatePending(page, conflict) {
      page.cursors = [];
      page.pending = { error: ${t('待办已变化或不可用，请更新后重试。', 'Tasks changed or are unavailable. Refresh and try again.')} };
      renderWorkspace();
      // Recover a stale baseline once. Repeated conflicts must not cause a refresh loop.
      if (conflict && !page.recovering) {
        page.recovering = true;
        void refreshCollaboration();
      }
    }

    async function loadPendingPage(page, cursors = [], filter = page.filter || 'all') {
      const { groupId, membershipId, sessionId } = page;
      if (state.stack.at(-1)?.page !== page || state.activeGroupId !== groupId) return;
      const first = !page.pending;
      const request = page.pending = {};
      const version = page.version = state.stateRevision;
      page.cursors = cursors;
      page.filter = filter;
      if (!first) renderWorkspace(true);
      const after = cursors.at(-1);
      const res = await sendCollab('collab.getPendingPage', {
        groupId, ...(membershipId && { membershipId }), ...(filter !== 'all' && { kind: filter }), ...(after && { after })
      }, { expectedStateRevision: version });
      if (page.pending !== request || state.stack.at(-1)?.page !== page || groupId !== state.activeGroupId) return;
      const data = res.data?.pending;
      if (!res.ok || res.stateRevision !== version || state.stateRevision !== version || !data ||
          data.items.some(item => (membershipId && (item.membershipId !== membershipId || item.sessionId !== sessionId)) ||
            (filter !== 'all' && item.kind !== filter))) {
        return invalidatePending(page, res.error?.code === 'CONFLICT' || (res.ok && res.stateRevision !== version));
      }
      request.data = data;
      page.recovering = false;
      renderWorkspace();
      if (page.returnTo) {
        document.getElementById(page.returnTo)?.focus();
        page.returnTo = undefined;
      }
    }

    function renderPendingPage(page, focusHeading) {
      const header = pageHeader(${t('待办事项', 'Tasks')}, focusHeading);
      collabMain.append(header);
      if (page.groupId !== state.activeGroupId) {
        page.pending = undefined;
        collabMain.append(element('div', 'banner warn', ${t('协作组已切换，请返回。', 'The group changed. Go back to continue.')}));
        return;
      }
      if (page.version !== state.stateRevision) page.pending = undefined;
      if (!page.pending) void loadPendingPage(page, page.version === state.stateRevision ? page.cursors : []);
      const { data, error } = page.pending;
      header.append(revisionButton('btn-refresh-pending', ${t('更新', 'Refresh')}, () => {
        page.recovering = false;
        return error ? refreshCollaboration() : loadPendingPage(page);
      }, 'link-button'));
      const scope = page.membershipId ? page.name + ' #' + shortId(page.sessionId) : ${t('全组', 'Entire group')};
      const list = section(scope, state.activeGroup.group.name);
      const filters = element('div', 'pending-filters');
      for (const [filter, label] of Object.entries(pendingKinds)) {
        const count = data && (filter === 'all' ? pendingTotal(data.counts) : data.counts[filter]);
        const button = revisionButton('pending-kind-' + filter, data ? label + ' ' + count : label,
          () => loadPendingPage(page, [], filter));
        button.setAttribute('aria-pressed', String(page.filter === filter));
        filters.append(button);
      }
      list.append(filters);
      collabMain.append(list);
      if (!data) {
        list.append(element('div', error ? 'banner warn' : 'loading', error || ${t('正在读取待办…', 'Loading tasks…')}));
        return;
      }
      if (!data.items.length) {
        list.append(element('div', 'card-body field-hint', page.cursors.length
          ? ${t('本页已无待办，可返回上一页。', 'No tasks left here. Return to the previous page.')} : page.filter === 'all' ? ${t('当前范围暂无待办。', 'No tasks in this scope.')} : ${t('这一类暂无待办。', 'No tasks in this category.')}));
      }
      for (const item of data.items) {
        const { seq, membershipId, sessionId, kind } = item;
        const id = membershipId + '-' + seq;
        const row = element('div', 'static-row pending-row');
        const head = element('div', 'row-head');
        head.append(
          revisionButton('pending-revision-' + id, 'v' + seq + ' · ' + item.title,
            button => openRevisionDetail(page.groupId, seq, button), 'link-button row-title'),
          element('span', 'tag' + (kind === 'blocked' ? ' critical' : ''), pendingKinds[kind])
        );
        const actions = element('div', 'row-head');
        actions.append(revisionButton('pending-session-' + id, revisionSessionLabel(item),
          button => openSessionDetail(sessionId, button, membershipId), 'link-button'));
        if (kind !== 'blocked') {
          actions.append(revisionButton('pending-handoff-' + id, kind === 'approval' ? ${t('去交接', 'Hand off')} : ${t('去核实', 'Verify')},
            button => openMemberChecklist(page.groupId, item, button, seq)));
        }
        row.append(head);
        if (item.reason) {
          const reason = item.reason === 'authorized' ? approvalStateLabel(item.agent) : pendingReasons[item.reason];
          row.append(element('div', 'row-sub', reason + (item.received ? ${t(' · 已接收 · 回执保留', ' · Received · Receipt retained')} : '')));
        }
        row.append(actions);
        list.append(row);
      }
      if (page.cursors.length || data.nextCursor) {
        const nav = element('div', 'card-body');
        nav.append(revisionPager('pending', page.cursors, data.nextCursor, next => loadPendingPage(page, next)));
        list.append(nav);
      }
    }

    function revisionSearchParams() {
      const { activeGroupId: groupId, revisionsFilter: status, revisionsTopic: topic, revisionLabelFilter: labels } = state;
      return { groupId, query: state.revisionsQuery.trim(), status, ...(topic !== 'all' && { topic }), ...(labels && { labels }) };
    }

    function revisionQueryError(query) {
      if (/[\\x00-\\x1f\\x7f-\\x9f]/.test(state.revisionsQuery)) return ${t('搜索词不能包含控制字符。', 'Remove control characters from your search.')};
      if (query.length > 128 || query.split(/\\s+/).length > 8) return ${t('请缩短搜索词，最多 128 个字符、8 个词。', 'Use up to 128 characters and 8 terms.')};
    }

    async function searchRevisionPage(params, search) {
      const after = search.cursors.at(-1);
      const res = await sendCollab('collab.searchRevisions', {
        ...params, ...(after && { after })
      }, { expectedStateRevision: search.version });
      const data = res.data?.search;
      const cursor = data?.nextCursor;
      if (!res.ok || res.stateRevision !== search.version || !Array.isArray(data?.items) ||
          (cursor && (!Number.isInteger(cursor.rank) || cursor.rank < 0 || cursor.rank > 4 ||
            !Number.isSafeInteger(cursor.seq) || cursor.seq < 1)) ||
          data.items.some(item => item?.groupId !== params.groupId || !Number.isSafeInteger(item.seq) || item.seq < 1 ||
            (params.topic && item.topic !== params.topic) || (params.status === 'active' && item.status !== 'active'))) {
        const expired = res.ok || revisionAccessLost(res);
        return { expired, error: expired
          ? ${t('搜索结果已失效，请刷新后重试。', 'Search results are out of date. Refresh and try again.')} : ${t('搜索失败，请重试或缩小搜索范围。', 'Search failed. Try again or narrow your query.')} };
      }
      return data;
    }

    function appendRevisionSummary(row, rev, showTime = false) {
      const head = element('div', 'revision-title');
      const status = rev.risk === 'critical' ? ' critical' : rev.status === 'active' ? ' active' : '';
      head.append(element('span', 'version', 'v' + rev.seq), element('span', 'row-title', rev.title),
        element('span', 'revision-state' + status, revisionStatusLabel(rev.status)));
      const sub = element('div', 'row-sub');
      sub.append(element('span', undefined, topicLabel(rev.topic) + ' · ' + rev.subject));
      if (showTime) sub.append(element('span', undefined, formatTime(rev.publishedAtMs)));
      row.append(head, sub);
    }

    function memoryRevisionRow(rev, search) {
      const { groupId, seq } = rev;
      const row = revisionButton('mem-rev-' + seq, undefined, button => {
        if (search === state.revisionSearch) return openRevisionDetail(groupId, seq, button);
      }, 'list-row');
      appendRevisionSummary(row, rev, true);
      if (search && rev.snippet) row.append(element('div', 'row-sub', rev.snippet));
      return row;
    }

    function renderMemoryHome() {
      if (!state.activeGroupId) {
        const card = element('section', 'section');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', ${t('请先创建协作组', 'Create a group first')}),
          element('p', 'empty-copy', ${t('共享记忆按协作组隔离管理。创建协作组后即可发布和追踪修订。', 'Each group has its own shared memory. Create a group to publish and track revisions.')})
        );
        const btn = element('button', 'primary-button', ${t('新建协作组', 'Create group')});
        btn.type = 'button';
        btn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, btn));
        empty.append(btn);
        card.append(empty);
        collabMain.append(card);
        return;
      }

      const bar = element('div', 'filter-bar');
      const statusSel = element('select', 'select-input');
      statusSel.setAttribute('aria-label', ${t('按状态筛选', 'Filter by status')});
      for (const opt of [{ v: 'active', l: ${t('现行修订', 'Active revisions')} }, { v: 'all', l: ${t('全部历史', 'All history')} }]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (state.revisionsFilter === opt.v) node.selected = true;
        statusSel.append(node);
      }

      const topicSel = element('select', 'select-input');
      topicSel.setAttribute('aria-label', ${t('按主题筛选', 'Filter by topic')});
      const allOpt = element('option', undefined, ${t('全部主题', 'All topics')});
      allOpt.value = 'all';
      topicSel.append(allOpt);
      for (const topic of TOPICS) {
        const node = element('option', undefined, topic.label);
        node.value = topic.id;
        if (state.revisionsTopic === topic.id) node.selected = true;
        topicSel.append(node);
      }

      const publishBtn = element('button', 'primary-button', ${t('发布更新', 'Publish update')});
      publishBtn.id = 'btn-memory-publish';
      publishBtn.type = 'button';
      publishBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: state.activeGroupId }, publishBtn));
      const transferBtn = revisionButton('btn-memory-transfer', ${t('导入导出', 'Import or export')}, button => pushPage({
        kind: 'memoryTransfer', groupId: state.activeGroupId, version: state.stateRevision
      }, button));
      const actions = element('div', 'memory-actions');
      actions.append(publishBtn, transferBtn);
      bar.append(statusSel, topicSel);

      const searchRow = element('div', 'search-row');
      const searchInput = element('input', 'text-input');
      searchInput.id = 'memory-search-input';
      searchInput.type = 'search';
      searchInput.placeholder = ${t('搜正文、标题、业务键、主题或 v3', 'Search text, title, key, topic or v3')};
      searchInput.autocomplete = 'off';
      searchInput.spellcheck = false;
      searchInput.setAttribute('style', 'flex: 1; min-width: 0');
      searchInput.setAttribute('aria-label', ${t('搜索共享记忆', 'Search shared memory')});
      searchInput.setAttribute('aria-describedby', 'memory-search-hint');
      searchInput.value = state.revisionsQuery || '';
      const clearSearchBtn = revisionButton('btn-clear-memory-search', ${t('清空', 'Clear')}, clearSearch);
      clearSearchBtn.setAttribute('aria-label', ${t('清空搜索关键词', 'Clear search terms')});
      searchRow.append(searchInput, clearSearchBtn);
      const hint = element('div', 'sr-only', ${t('空格分词，需全部匹配。回车立即搜索，Esc 清空。', 'Separate terms with spaces to match all of them. Enter to search, Esc to clear.')});
      searchInput.title = hint.textContent;
      hint.id = 'memory-search-hint';
      const field = element('div', 'field memory-search');
      field.append(searchRow, hint);
      const filters = element('div', 'memory-filters');
      filters.append(field, bar, memoryLabelFilters(updateResults));
      collabMain.append(actions, filters);

      const sec = section(${t('共享记忆', 'Shared memory')}, '');
      sec.classList.add('home-list');
      const countNote = element('span', 'section-note');
      countNote.setAttribute('role', 'status');
      sec.firstChild.append(countNote);
      const list = element('div', 'row-list');
      sec.append(list);
      collabMain.append(sec);

      let composing = false;
      let timer;
      function renderRows(items, search, nextCursor) {
        if (!search && state.revisionsVersion === undefined && !items.length) {
          list.append(revisionButton('btn-reload-memory', ${t('重新读取共享记忆', 'Reload shared memory')}, () => refreshCollaboration()));
          return;
        }
        countNote.textContent = (search ? ${t('本页 ', 'This page · ')} : '') + items.length + ${t(' 条可见', ' visible')};
        if (!items.length) {
          list.append(element('div', 'card-body field-hint', search ? ${t('没有匹配的修订，请调整搜索词或筛选条件。', 'No matching revisions. Change the search or filters.')}
            : state.revisionsCursor ? ${t('已加载的修订中没有匹配项，可继续加载更早的修订。', 'No matches loaded. You can load earlier revisions.')} : ${t('当前筛选条件下没有修订。', 'No revisions match these filters.')}));
        }
        for (const rev of items) list.append(memoryRevisionRow(rev, search));
        const nav = element('div', 'card-body');
        if (search && (search.cursors.length || nextCursor)) {
          nav.append(revisionPager('memory-search', search.cursors, nextCursor, next => {
            if (search === state.revisionSearch) return updateResults(false, next, true);
          }));
        } else if (!search && state.revisionsCursor) {
          nav.append(revisionButton('btn-more-revisions', ${t('加载更早历史', 'Load earlier history')}, () => loadRevisions(true)));
        } else {
          return;
        }
        list.append(nav);
      }

      // Only the cursor history survives navigation. Snippets live in the current DOM alone.
      function updateResults(debounce = false, cursors = [], focus = false) {
        if (!searchInput.isConnected || state.stack.length || state.tab !== 'memory') return;
        clearTimeout(timer);
        if (!composing) state.revisionsQuery = searchInput.value;
        const params = revisionSearchParams();
        clearSearchBtn.className = searchInput.value ? 'secondary-button' : 'secondary-button hidden';
        state.revisionSearch = undefined;
        list.replaceChildren();
        countNote.textContent = '';
        if (!params.query && !params.labels && !composing) {
          return renderRows(state.revisions.filter(rev => (params.status === 'all' || rev.status === params.status) &&
            (!params.topic || rev.topic === params.topic)));
        }
        const search = state.revisionSearch = { groupId: params.groupId, version: state.stateRevision, cursors };
        if (composing) return;
        const error = revisionQueryError(params.query);
        if (error) return showError(error);
        countNote.textContent = ${t('正在搜索…', 'Searching…')};
        if (debounce) timer = setTimeout(load, 250);
        else return load();

        function current() {
          return state.revisionSearch === search && searchInput.isConnected && !state.stack.length &&
            state.tab === 'memory' && state.context.status === 'ready' && search.groupId === state.activeGroupId;
        }
        function showError(message, retry = false) {
          countNote.textContent = '';
          const warning = element('div', 'banner error', message);
          warning.setAttribute('role', 'alert');
          if (retry) {
            search.failed = true;
            warning.append(revisionButton('btn-retry-memory-search', ${t('刷新并重试', 'Refresh and retry')}, () => refreshCollaboration()));
          }
          list.append(warning);
        }
        async function load() {
          if (!current()) return;
          if (state.stateRevision !== search.version) return invalidateRevisionSearch();
          const page = await searchRevisionPage(params, search);
          if (!current()) return;
          if (state.stateRevision !== search.version) return invalidateRevisionSearch();
          if (page.error) {
            if (page.expired) {
              // Escape and tab changes must not uncover summaries from the rejected version.
              clearRevisionList();
              if (state.activeGroup) state.activeGroup.recentRevisions = [];
              search.cursors = [];
            }
            return showError(page.error, true);
          }
          renderRows(page.items, search, page.nextCursor);
          if (focus && (!document.activeElement || document.activeElement === document.body)) {
            const target = typeof focus === 'string' && document.getElementById(focus);
            (target || (page.items.length ? list.firstChild : searchInput)).focus();
          }
        }
      }

      function clearSearch() {
        composing = false;
        searchInput.value = '';
        updateResults();
        searchInput.focus();
      }
      statusSel.addEventListener('change', () => {
        state.revisionsFilter = statusSel.value;
        persistUiState();
        updateResults();
      });
      topicSel.addEventListener('change', () => {
        state.revisionsTopic = topicSel.value;
        persistUiState();
        updateResults();
      });
      searchInput.addEventListener('compositionstart', () => {
        composing = true;
        updateResults();
      });
      searchInput.addEventListener('compositionend', () => {
        composing = false;
        updateResults(true);
      });
      searchInput.addEventListener('input', event => {
        if (event?.isComposing) composing = true;
        updateResults(true);
      });
      searchInput.addEventListener('keydown', event => {
        if (composing || event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          return event.key === 'Enter' ? updateResults() : clearSearch();
        }
      });
      // A late normal page owns only the rows, never the focused input or the open filter form.
      updateMemoryRows = () => {
        if (!state.revisionSearch) updateResults();
      };
      const previous = state.revisionSearch;
      updateResults(false, previous?.cursors, previous?.returnTo);
    }
`);

export const COLLAB_HOME_SCRIPT = /* @__PURE__ */ collabHomeScript();
