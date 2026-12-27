export const COLLAB_HOME_SCRIPT = `
    function renderSessionsHome() {
      if (!state.activeGroup) {
        const card = element('section', 'section');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', '尚未创建协作组'),
          element('p', 'empty-copy', '无需配置 Hook 或模型接口即可离线创建协作组、添加会话档案、发布更新并预览手工交接。')
        );
        const actions = element('div', 'empty-actions');
        const createGroupBtn = element('button', 'primary-button', '新建协作组');
        createGroupBtn.id = 'btn-empty-create-group';
        createGroupBtn.type = 'button';
        createGroupBtn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, createGroupBtn));
        const createSessionBtn = element('button', 'secondary-button', '添加独立会话');
        createSessionBtn.id = 'btn-empty-create-session';
        createSessionBtn.type = 'button';
        createSessionBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, createSessionBtn));
        const viewStatsBtn = element('button', 'link-button', '查看用量统计 →');
        viewStatsBtn.id = 'btn-empty-view-stats';
        viewStatsBtn.type = 'button';
        viewStatsBtn.addEventListener('click', () => switchTab('stats'));
        actions.append(createGroupBtn, createSessionBtn, viewStatsBtn);
        empty.append(actions);
        card.append(empty);
        collabMain.append(card);
      } else {
        const overview = state.activeGroup;
        const counts = overview.counts;
        const pendingActionable = counts.approval + counts.ready;
        const latestActive = overview.recentRevisions.find(rev => rev.status === 'active');

        const hero = element('section', 'card');
        const heroBody = element('div', 'card-body');
        const heroHead = element('div', 'row-head');
        heroHead.append(
          element('div', 'row-title', latestActive?.title ||
            (overview.activeRevisionCount ? '仍有 ' + overview.activeRevisionCount + ' 条生效更新' : '当前组尚无生效更新')),
          element('span', 'tag' + (latestActive?.risk === 'critical' ? ' critical' : ''), latestActive ? 'v' + latestActive.seq : overview.group.name)
        );
        const summaryParts = [];
        if (counts.approval > 0) summaryParts.push(counts.approval + ' 项待确认');
        if (counts.ready > 0) summaryParts.push(counts.ready + ' 项可手工领取');
        if (counts.blocked) summaryParts.push(counts.blocked + ' 项前置失效');
        if (counts.paused > 0) summaryParts.push(counts.paused + ' 项已暂停');
        if (summaryParts.length === 0) summaryParts.push(counts.total > 0 ? '当前无待收项' : '发布变更后会按订阅生成交接清单');
        heroBody.append(heroHead, element('div', 'field-hint', summaryParts.join(' · ')));

        const heroActions = element('div', 'btn-row');
        if (pendingActionable > 0) {
          const syncBtn = element('button', 'primary-button full', '预览同步清单 · ' + pendingActionable + ' 项');
          syncBtn.id = 'btn-open-sync';
          syncBtn.type = 'button';
          syncBtn.addEventListener('click', () => pushPage({ kind: 'syncChecklist', groupId: overview.group.id }, syncBtn));
          heroActions.append(syncBtn);
        }
        heroActions.append(revisionButton('btn-open-pending', '组内待办',
          button => pushPage({ kind: 'pending', groupId: overview.group.id }, button)));
        const pubBtn = element('button', pendingActionable > 0 ? 'secondary-button' : 'primary-button', '发布更新');
        pubBtn.id = 'btn-hero-publish';
        pubBtn.type = 'button';
        pubBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: overview.group.id }, pubBtn));
        heroActions.append(pubBtn);
        heroBody.append(heroActions);
        hero.append(heroBody);
        collabMain.append(hero);

        const membersSec = section('组内会话', overview.memberCount + ' 个成员');
        const addBtn = element('button', 'link-button', '+ 添加会话');
        addBtn.id = 'btn-add-member';
        addBtn.type = 'button';
        addBtn.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: overview.group.id }, addBtn));
        membersSec.firstChild.append(addBtn);

        const nameCounts = new Map();
        for (const member of overview.members) {
          nameCounts.set(member.name, (nameCounts.get(member.name) || 0) + 1);
        }

        const list = element('div', 'row-list');
        if (overview.members.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '组内还没有会话。可新建会话档案或将独立会话加入本组。'));
          list.append(emptyNote);
        } else {
          for (const member of overview.members) {
            const row = element('button', 'list-row');
            row.id = 'member-row-' + member.membershipId;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(member.sessionId, row));
            const head = element('div', 'row-head');
            const displayName = (nameCounts.get(member.name) || 0) > 1
              ? member.name + ' #' + shortId(member.sessionId)
              : member.name;
            head.append(element('span', 'row-title', displayName), element('span', 'tag', member.agent));
            const sub = element('div', 'row-sub');
            const stateBits = [];
            if (member.mode === 'paused') stateBits.push('暂停接收');
            else {
              if (member.counts.approval > 0) stateBits.push(member.counts.approval + ' 待确认');
              if (member.counts.ready > 0) stateBits.push(member.counts.ready + ' 可领取');
              if (member.counts.blocked) stateBits.push(member.counts.blocked + ' 前置失效');
              if (stateBits.length === 0) stateBits.push('暂无待收');
            }
            if (member.hasGap) stateBits.push('存在更早缺口');
            sub.append(element('span', undefined, member.role), element('span', undefined, stateBits.join(' · ')));
            row.append(head, sub);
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

        const recentSec = section('最近变更', '');
        const allBtn = element('button', 'link-button', '全部');
        allBtn.type = 'button';
        allBtn.addEventListener('click', () => switchTab('memory'));
        recentSec.firstChild.append(allBtn);
        const revList = element('div', 'row-list');
        if (overview.recentRevisions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '暂无发布记录。'));
          revList.append(emptyNote);
        } else {
          for (const rev of overview.recentRevisions) {
            const row = element('button', 'list-row');
            row.id = 'recent-rev-' + rev.seq;
            row.type = 'button';
            row.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.seq, row));
            const head = element('div', 'row-head');
            head.append(
              element('span', 'row-title', 'v' + rev.seq + ' · ' + rev.title),
              element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), revisionStatusLabel(rev.status))
            );
            row.append(head, element('div', 'row-sub', topicLabel(rev.topic) + ' · ' + rev.subject));
            revList.append(row);
          }
        }
        recentSec.append(revList);
        collabMain.append(recentSec);
      }

      if (state.independentSessions.length > 0 || state.activeGroup) {
        const indSec = section('独立会话', (state.nextIndependentCursor ? '已加载 ' : '') + state.independentSessions.length + ' 个');
        const addInd = element('button', 'link-button', '+ 独立档案');
        addInd.id = 'btn-add-independent';
        addInd.type = 'button';
        addInd.addEventListener('click', () => pushPage({ kind: 'createSession', groupId: null }, addInd));
        indSec.firstChild.append(addInd);
        const list = element('div', 'row-list');
        if (state.independentSessions.length === 0) {
          const emptyNote = element('div', 'card-body');
          emptyNote.append(element('div', 'field-hint', '暂无独立会话。独立会话仅维护私有进度，入组前不接收组内变更。'));
          list.append(emptyNote);
        } else {
          for (const sess of state.independentSessions) {
            const row = element('button', 'list-row');
            row.id = 'ind-session-' + sess.id;
            row.type = 'button';
            row.addEventListener('click', () => openSessionDetail(sess.id, row));
            const head = element('div', 'row-head');
            head.append(element('span', 'row-title', sess.name + ' #' + shortId(sess.id)), element('span', 'tag', sess.agent));
            row.append(head, element('div', 'row-sub', sess.role + ' · 未入组'));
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

    const pendingKinds = { all: '全部', approval: '待批准', verify: '待核实', blocked: '前置失效' };
    const pendingReasons = {
      unavailable: '前置不可用', overflow: '前置超限', handedOff: '已交给通道',
      unknown: '发送结果未知', failed: '发送失败'
    };

    function invalidatePending(page, conflict) {
      page.cursors = [];
      page.pending = { error: '待办已变化或不可用，请更新后重试。' };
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
      const header = pageHeader('待办事项', focusHeading);
      collabMain.append(header);
      if (page.groupId !== state.activeGroupId) {
        page.pending = undefined;
        collabMain.append(element('div', 'banner warn', '协作组已切换，请返回。'));
        return;
      }
      if (page.version !== state.stateRevision) page.pending = undefined;
      if (!page.pending) void loadPendingPage(page, page.version === state.stateRevision ? page.cursors : []);
      const { data, error } = page.pending;
      header.append(revisionButton('btn-refresh-pending', '更新', () => {
        page.recovering = false;
        return error ? refreshCollaboration() : loadPendingPage(page);
      }, 'link-button'));
      const scope = page.membershipId ? page.name + ' #' + shortId(page.sessionId) : '全组';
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
        list.append(element('div', error ? 'banner warn' : 'loading', error || '正在读取待办…'));
        return;
      }
      if (!data.items.length) {
        list.append(element('div', 'card-body field-hint', page.cursors.length
          ? '本页已无待办，可返回上一页。' : page.filter === 'all' ? '当前范围暂无待办。' : '这一类暂无待办。'));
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
          actions.append(revisionButton('pending-handoff-' + id, kind === 'approval' ? '去交接' : '去核实',
            button => openMemberChecklist(page.groupId, item, button, seq)));
        }
        row.append(head);
        if (item.reason) {
          const reason = item.reason === 'authorized' ? approvalStateLabel(item.agent) : pendingReasons[item.reason];
          row.append(element('div', 'row-sub', reason + (item.received ? ' · 已接收 · 回执保留' : '')));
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

    function renderMemoryHome() {
      if (!state.activeGroupId) {
        const card = element('section', 'section');
        const empty = element('div', 'empty');
        empty.append(
          element('h2', 'empty-title', '请先创建协作组'),
          element('p', 'empty-copy', '共享记忆按协作组隔离管理。创建协作组后即可发布和追踪修订。')
        );
        const btn = element('button', 'primary-button', '新建协作组');
        btn.type = 'button';
        btn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, btn));
        empty.append(btn);
        card.append(empty);
        collabMain.append(card);
        return;
      }

      const bar = element('div', 'filter-bar');
      const statusSel = element('select', 'select-input');
      statusSel.setAttribute('aria-label', '按状态筛选');
      for (const opt of [{ v: 'active', l: '现行修订' }, { v: 'all', l: '全部历史' }]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (state.revisionsFilter === opt.v) node.selected = true;
        statusSel.append(node);
      }

      const topicSel = element('select', 'select-input');
      topicSel.setAttribute('aria-label', '按主题筛选');
      const allOpt = element('option', undefined, '全部主题');
      allOpt.value = 'all';
      topicSel.append(allOpt);
      for (const topic of TOPICS) {
        const node = element('option', undefined, topic.label);
        node.value = topic.id;
        if (state.revisionsTopic === topic.id) node.selected = true;
        topicSel.append(node);
      }

      const publishBtn = element('button', 'primary-button', '发布更新');
      publishBtn.id = 'btn-memory-publish';
      publishBtn.type = 'button';
      publishBtn.addEventListener('click', () => pushPage({ kind: 'publish', groupId: state.activeGroupId }, publishBtn));
      bar.append(statusSel, topicSel, publishBtn);
      collabMain.append(bar);

      const searchRow = element('div', 'search-row');
      const searchInput = element('input', 'text-input');
      searchInput.id = 'memory-search-input';
      searchInput.type = 'search';
      searchInput.placeholder = '搜索标题、业务键或版本号 (如 v3)...';
      searchInput.setAttribute('aria-label', '搜索共享记忆');
      searchInput.value = state.revisionsQuery || '';
      const clearSearchBtn = element('button', 'secondary-button', '清空');
      clearSearchBtn.type = 'button';
      clearSearchBtn.setAttribute('aria-label', '清空搜索关键词');
      if (!state.revisionsQuery) clearSearchBtn.classList.add('hidden');
      searchRow.append(searchInput, clearSearchBtn);
      collabMain.append(searchRow);

      const sec = section('共享记忆', '');
      const countNote = sec.querySelector('.section-note');
      const list = element('div', 'row-list');
      sec.append(list);

      function renderFilteredRevisions() {
        const query = (state.revisionsQuery || '').trim().toLowerCase();
        const filtered = state.revisions.filter(rev => {
          if (state.revisionsFilter === 'active' && rev.status !== 'active') return false;
          if (state.revisionsTopic !== 'all' && rev.topic !== state.revisionsTopic) return false;
          if (query) {
            const hay = ('v' + rev.seq + ' ' + rev.title + ' ' + rev.subject + ' ' + topicLabel(rev.topic)).toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        });
        if (countNote) countNote.textContent = filtered.length + ' 条可见';
        clearSearchBtn.classList.toggle('hidden', !query);
        list.replaceChildren();
        if (filtered.length === 0) {
          const note = element('div', 'card-body');
          const hint = state.revisionsCursor ? '已加载的修订中没有匹配项，可继续加载更早的修订。'
            : query ? '没有匹配「' + state.revisionsQuery.trim() + '」的修订。' : '当前筛选条件下没有修订。';
          note.append(element('div', 'field-hint', hint));
          list.append(note);
        } else {
          for (const rev of filtered) {
            const row = element('button', 'list-row');
            row.id = 'mem-rev-' + rev.seq;
            row.type = 'button';
            row.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.seq, row));
            const head = element('div', 'row-head');
            head.append(
              element('span', 'row-title', 'v' + rev.seq + ' · ' + rev.title),
              element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), revisionStatusLabel(rev.status))
            );
            const sub = element('div', 'row-sub');
            sub.append(
              element('span', undefined, topicLabel(rev.topic) + ' · ' + rev.subject),
              element('span', undefined, formatTime(rev.publishedAtMs))
            );
            row.append(head, sub);
            list.append(row);
          }
        }
      }

      statusSel.addEventListener('change', () => {
        state.revisionsFilter = statusSel.value;
        persistUiState();
        renderFilteredRevisions();
      });
      topicSel.addEventListener('change', () => {
        state.revisionsTopic = topicSel.value;
        persistUiState();
        renderFilteredRevisions();
      });
      searchInput.addEventListener('input', () => {
        state.revisionsQuery = searchInput.value;
        renderFilteredRevisions();
      });
      clearSearchBtn.addEventListener('click', () => {
        state.revisionsQuery = '';
        searchInput.value = '';
        renderFilteredRevisions();
        searchInput.focus();
      });

      renderFilteredRevisions();

      if (state.revisionsCursor) {
        const moreWrap = element('div', 'card-body');
        const moreBtn = element('button', 'secondary-button', '加载更早历史');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => void loadRevisions(true));
        moreWrap.append(moreBtn);
        sec.append(moreWrap);
      }
      collabMain.append(sec);
    }
`;
