export const COLLAB_CORE_SCRIPT = `
    const TOPICS = [
      { id: 'model', label: '模型设计' },
      { id: 'api', label: '接口协议' },
      { id: 'implementation', label: '工程实现' },
      { id: 'test', label: '测试验证' },
      { id: 'data', label: '数据实验' }
    ];
    const AGENTS = ['Antigravity', 'Codex', 'Claude Code', 'agy CLI', 'Gemini CLI', '其他'];

    function isAntigravity(agent) {
      return agent === 'Antigravity' || agent === 'agy CLI';
    }

    let lastPayload = null;

    let usageDateRange = 'all';
    let selectedUsageDay = '';
    let collapsedSections = { models: false, recent: false };
    let currentViewId = '';
    const pendingRequests = new Map();
    let snapshotSerial = 0;
    let revisionSerial = 0;
    let updateMemoryRows;
    let visibleTransfer;
    let announcementTimer;

    const state = {
      tab: 'sessions',
      context: { status: 'no_project', roots: [] },
      stateRevision: 0,
      groups: [],
      nextGroupCursor: undefined,
      independentSessions: [],
      nextIndependentCursor: undefined,
      activeGroupId: undefined,
      activeGroupByRoot: {},
      activeGroup: undefined,
      overviewRevision: undefined,
      revisions: [],
      revisionsVersion: undefined,
      revisionsCursor: undefined,
      revisionsFilter: 'active',
      revisionsTopic: 'all',
      revisionsQuery: '',
      revisionLabelFilter: undefined,
      revisionSearch: undefined,
      switching: false,
      notice: null,
      stack: [],
      openingSession: undefined,
      compacting: new Set(),
      draftDirty: false,
      pendingSwitch: null
    };

    function persistUiState() {
      try {
        vscode.setState({
          tab: state.tab,
          activeGroupByRoot: state.activeGroupByRoot,
          usageDateRange,
          collapsedSections,
          revisionsFilter: state.revisionsFilter,
          revisionsTopic: state.revisionsTopic
        });
      } catch {
        // Ignore state persistence failures in restricted environments.
      }
    }

    function restoreUiState() {
      try {
        const saved = vscode.getState();
        if (!saved || typeof saved !== 'object') return;
        if (saved.tab === 'sessions' || saved.tab === 'memory' || saved.tab === 'stats') {
          state.tab = saved.tab;
        }
        if (saved.activeGroupByRoot && typeof saved.activeGroupByRoot === 'object') {
          state.activeGroupByRoot = { ...saved.activeGroupByRoot };
        }
        if (saved.usageDateRange === 'all' || saved.usageDateRange === '7d' || saved.usageDateRange === 'today') {
          usageDateRange = saved.usageDateRange;
        }
        if (saved.collapsedSections && typeof saved.collapsedSections === 'object') {
          collapsedSections = {
            models: Boolean(saved.collapsedSections.models),
            recent: Boolean(saved.collapsedSections.recent)
          };
        }
        if (saved.revisionsFilter === 'active' || saved.revisionsFilter === 'all') {
          state.revisionsFilter = saved.revisionsFilter;
        }
        if (TOPICS.some(topic => topic.id === saved.revisionsTopic)) {
          state.revisionsTopic = saved.revisionsTopic;
        }
      } catch {
        // Ignore corrupt saved state.
      }
      for (const button of tabButtons) {
        button.setAttribute('aria-selected', button.dataset.tab === state.tab ? 'true' : 'false');
      }
      for (const button of dayRangeButtons) {
        button.setAttribute('aria-pressed', button.dataset.dayRange === usageDateRange ? 'true' : 'false');
      }
      if (state.tab === 'stats') {
        collabMain.classList.add('hidden');
        statsMain.classList.remove('hidden');
      }
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function section(title, note) {
      const root = element('section', 'section');
      const header = element('header', 'section-header');
      header.append(element('div', 'section-title', title));
      if (note) header.append(element('div', 'section-note', note));
      root.append(header);
      return root;
    }

    function announce(text) {
      clearTimeout(announcementTimer);
      liveStatus.textContent = '';
      announcementTimer = setTimeout(() => { liveStatus.textContent = text; }, 10);
    }

    function setNotice(kind, title, message, sessionId) {
      state.notice = kind ? { kind, title, message, sessionId } : null;
      renderNotice();
      if (title) announce(title + (message ? '：' + message : ''));
    }

    function renderNotice() {
      noticeSlot.replaceChildren();
      if (state.notice?.sessionId && state.stack.at(-1)?.page.detail?.session?.id !== state.notice.sessionId) {
        state.notice = null;
        clearTimeout(announcementTimer);
        liveStatus.textContent = '';
      }
      if (!state.notice) return;
      const box = element('div', 'banner ' + state.notice.kind);
      box.setAttribute('role', state.notice.kind === 'error' ? 'alert' : 'status');
      if (state.notice.title) box.append(element('div', 'banner-title', state.notice.title));
      if (state.notice.message) box.append(element('div', undefined, state.notice.message));
      const row = element('div', 'btn-row');
      const dismiss = element('button', 'link-button', '关闭提示');
      dismiss.type = 'button';
      dismiss.setAttribute('aria-label', '关闭当前提示');
      dismiss.addEventListener('click', () => setNotice(null));
      row.append(dismiss);
      box.append(row);
      noticeSlot.append(box);
    }

    function nextRequestId(prefix) {
      return (prefix || 'req') + '-' + crypto.randomUUID();
    }

    function sendCollab(type, payload, options) {
      if (!currentViewId) {
        return Promise.resolve({ ok: false, error: { code: 'INVALID_VIEW', message: '视图尚未就绪。' } });
      }
      const requestId = options?.requestId || nextRequestId('req');
      const message = {
        protocol: 1,
        type,
        requestId,
        viewId: currentViewId,
        ...(options?.expectedStateRevision !== undefined ? { expectedStateRevision: options.expectedStateRevision } : {}),
        payload: payload || {}
      };
      const prior = pendingRequests.get(requestId);
      if (prior) {
        if (prior.signature === JSON.stringify(message)) return prior.promise;
        return Promise.resolve({ ok: false, error: {
          code: 'IDEMPOTENCY_MISMATCH', message: '该请求仍在处理，请等待完成后再修改。'
        } });
      }
      const pending = { viewId: currentViewId, signature: JSON.stringify(message) };
      pending.promise = new Promise(resolve => { pending.resolve = resolve; });
      pendingRequests.set(requestId, pending);
      vscode.postMessage(message);
      return pending.promise;
    }

    function topicLabel(id) {
      return TOPICS.find(item => item.id === id)?.label || id;
    }

    function modeLabel(mode, canPull) {
      if (mode === 'auto') return canPull ? '下轮自动（需主动拉取）' : '下轮自动（当前手工）';
      if (mode === 'paused') return '暂停接收';
      return '每次确认';
    }

    function revisionStatusLabel(status) {
      if (status === 'active') return '生效中';
      if (status === 'replaced') return '已替代';
      if (status === 'withdrawn') return '已撤回';
      return '待复核';
    }

    function receiptSourceLabel(source) {
      return source === 'agent' ? 'Agent 回执' : '手工核实';
    }

    function approvalStateLabel(agent) {
      return isAntigravity(agent) ? '旧许可记录 · 待核实' : '已授权 · 未发送';
    }

    function inboxStateLabel(item, agent = item.agent) {
      if (item.state === 'received') return '已接收 · ' + receiptSourceLabel(item.evidence);
      if (item.state === 'paused') return '暂停接收';
      if (item.state === 'blocked') return item.evidence ? '前置失效 · 待核实' : '前置失效';
      if (item.evidence === 'failed') return '发送失败';
      if (item.evidence === 'handedOff') return '已交给通道 · 待核实';
      if (item.evidence === 'unknown') return '结果未知 · 待核实';
      if (item.approvalExpiresAtMs > Date.now()) return approvalStateLabel(agent);
      return item.state === 'approval' ? '待确认' : '可手工领取';
    }

    function shortId(id) {
      return id && id.length > 6 ? id.slice(-6) : String(id || '');
    }

    function compactNumber(value) {
      const number = Number(value) || 0;
      if (number < 1000) return String(number);
      if (number < 1e6) return (number / 1000).toFixed(number < 1e4 ? 1 : 0) + 'K';
      if (number < 1e9) return (number / 1e6).toFixed(number < 1e7 ? 1 : 0) + 'M';
      return (number / 1e9).toFixed(1) + 'B';
    }

    function formatPercent(value) {
      return (Math.max(0, Math.min(1, Number(value) || 0)) * 100).toFixed(1) + '%';
    }

    function formatTime(timestampMs, full = false) {
      if (full) return Number.isSafeInteger(timestampMs) ? new Date(timestampMs).toLocaleString('zh-CN') : '未记录';
      if (!timestampMs) return '未知';
      return new Date(timestampMs).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    }

    function switchTab(nextTab) {
      requestContextChange(() => {
        if (nextTab !== 'memory') clearRevisionSearch();
        state.tab = nextTab;
        persistUiState();
        for (const button of tabButtons) {
          button.setAttribute('aria-selected', button.dataset.tab === nextTab ? 'true' : 'false');
        }
        if (nextTab === 'memory' && state.activeGroupId && state.revisionsVersion !== state.stateRevision) {
          void loadRevisions(false);
        }
        renderWorkspace();
      });
    }

    function pushPage(page, triggerEl) {
      if (hasDraft()) return requestNavigation(() => pushPage(page, triggerEl));
      // Delivery evidence and expiring grants can change without a new project revision.
      const current = state.stack.at(-1)?.page;
      if (current?.stale && !current.draft && versionedRevisionPage(current)) state.stack.pop();
      if (current?.kind === 'pending') current.pending = undefined;
      if (current?.kind === 'syncChecklist') current.receiver = undefined;
      state.stack.push({ page, scrollY: window.scrollY, triggerId: triggerEl?.id || '' });
      renderWorkspace(true);
    }

    function popPage() {
      if (hasDraft()) return requestNavigation(popPage);
      const current = state.stack.at(-1)?.page;
      if (current && revisionPageExpired(current, state.stateRevision)) {
        discardRevisionHistory(true);
        return renderWorkspace();
      }
      if (current?.kind === 'restorePreview' && current.saving) {
        setNotice('warn', '正在保存恢复记录', '请等待保存完成后再返回会话详情。');
        return;
      }
      const popped = state.stack.pop();
      state.draftDirty = false;
      state.pendingSwitch = null;
      const parent = state.stack.at(-1)?.page;
      if (!parent && state.revisionSearch) state.revisionSearch.returnTo = popped?.triggerId;
      if (parent?.kind === 'pending') parent.returnTo = popped.triggerId;
      if (parent?.kind === 'sessionDetail' && (current.kind === 'pending' || parent.inbox?.pendingCounts) && !parent.restoreReload) {
        parent.restoreReload = 'pending';
        parent.returnTo = popped.triggerId;
      }
      renderWorkspace();
      if (!parent && state.tab === 'memory' && state.activeGroupId && state.revisionsVersion !== state.stateRevision) {
        if (current?.stale) void refreshCollaboration();
        else void loadRevisions(false);
      }
      if (popped) {
        window.scrollTo(0, popped.scrollY || 0);
        if (popped.triggerId) {
          const target = document.getElementById(popped.triggerId);
          if (target) target.focus();
        }
      }
    }

    function pageHeader(title, focusHeading) {
      const wrap = element('div', 'page-header');
      const back = element('button', 'secondary-button', '← 返回');
      back.id = 'btn-page-back';
      back.type = 'button';
      back.setAttribute('aria-label', '返回上一页');
      back.addEventListener('click', () => popPage());
      const heading = element('h2', undefined, title);
      heading.tabIndex = -1;
      wrap.append(back, heading);
      if (focusHeading) setTimeout(() => heading.focus(), 0);
      return wrap;
    }

    function hasDraft() {
      const page = state.stack.at(-1)?.page;
      return state.draftDirty || Boolean(page?.blockerDraft || (page?.kind === 'revisionLabels' && page.saving));
    }

    function requestNavigation(action) {
      if (!hasDraft()) return action();
      const page = state.stack.at(-1)?.page;
      if (page?.kind === 'revisionLabels' && page.saving) {
        setNotice('warn', '正在保存分类与标签', '请等待保存完成后再离开。');
        return;
      }
      state.pendingSwitch = action;
      renderContextBar();
      document.getElementById('btn-keep-draft')?.focus();
    }

    function requestContextChange(action) {
      requestNavigation(() => {
        state.openingSession = undefined;
        state.stack = [];
        state.pendingSwitch = null;
        action();
      });
    }

    function clearRevisionSearch() {
      state.revisionsQuery = '';
      state.revisionLabelFilter = undefined;
      state.revisionSearch = undefined;
    }

    function clearRevisionList() {
      revisionSerial++;
      state.revisions = [];
      state.revisionsVersion = undefined;
      state.revisionsCursor = undefined;
    }

    function clearRevisions(keepFilters = false) {
      clearRevisionList();
      if (keepFilters) state.revisionSearch = undefined;
      else clearRevisionSearch();
      if (state.activeGroup) state.activeGroup.recentRevisions = [];
    }

    function versionedRevisionPage(page) {
      return ['revisionDetail', 'revisionTimeline', 'revisionInsights', 'memoryTransfer', 'revisionLabels'].includes(page.kind) ||
        (page.kind === 'publish' && page.baseSeq !== undefined);
    }

    function revisionPageExpired(page, version) {
      if (!versionedRevisionPage(page) || page.stale) return false;
      const groupId = page.kind === 'revisionDetail' ? page.revision.groupId : page.groupId;
      return groupId !== state.activeGroupId || page.version !== version;
    }

    function discardRevisionHistory(keepFilters = false) {
      // Purge dependent views and their anchors without closing a newer form.
      const last = state.stack.findLastIndex(({ page }) => versionedRevisionPage(page));
      const current = state.stack.at(-1)?.page;
      if (last >= 0 && last === state.stack.length - 1) {
        state.pendingSwitch = null;
        if (state.draftDirty && current.initialDraft && current.draft) {
          // Keep only user edits. The original fields and the covered detail may have been cleared.
          const draft = {};
          for (const [key, value] of Object.entries(current.draft)) {
            if (value !== current.initialDraft[key]) draft[key] = value;
          }
          state.draftDirty = Object.keys(draft).length > 0;
          state.stack = state.draftDirty ? [{ page: { kind: current.kind, seq: current.seq,
            baseSeq: current.baseSeq, draft, stale: true } }] : [];
        } else if (current.stale && state.draftDirty) {
          state.stack.splice(0, last);
        } else {
          state.draftDirty = false;
          state.stack = [];
        }
      } else {
        state.stack.splice(0, last + 1);
      }
      clearRevisions(keepFilters);
    }

    function invalidateRevisionSearch(title = '搜索结果已失效', refresh = true) {
      discardRevisionHistory();
      const page = state.stack.at(-1)?.page;
      if (page) {
        if (page.kind === 'sessionDetail' && page.inbox) {
          page.inbox = { ...page.inbox, items: [], nextCursor: undefined };
          replaceSessionInbox(page);
          void refreshSessionInbox(page);
        } else if (page.kind === 'syncChecklist') {
          page.receiver = undefined;
          renderWorkspace();
        } else if (page.kind === 'publish' || page.kind === 'revisionLabels') renderWorkspace();
        return;
      }
      setNotice('warn', title, '请刷新并核对最新修订。');
      renderWorkspace();
      if (refresh) void refreshCollaboration();
    }

    // Dispose the owner of the outgoing DOM even when navigation already replaced the stack.
    function clearCollabMain() {
      if (visibleTransfer && typeof dismissMemoryTransfer === 'function') void dismissMemoryTransfer(visibleTransfer);
      visibleTransfer = undefined;
      updateMemoryRows = undefined;
      collabMain.replaceChildren();
    }

    function resetCollaboration(context) {
      clearCollabMain();
      // Detach continuations owned by the previous scope, including open-detail actions.
      pendingRequests.clear();
      state.openingSession = undefined;
      state.compacting = new Set();
      snapshotSerial++;
      clearRevisions();
      state.context = context;
      state.stateRevision = 0;
      state.stack = [];
      state.draftDirty = false;
      state.pendingSwitch = null;
      state.groups = [];
      state.independentSessions = [];
      state.nextGroupCursor = state.nextIndependentCursor = undefined;
      state.activeGroup = state.activeGroupId = undefined;
      state.overviewRevision = undefined;
      state.switching = false;
      state.notice = null;
      clearTimeout(announcementTimer);
      liveStatus.textContent = '';
      updateTabCounts();
    }

    function initCollaboration(message) {
      const context = message.context;
      // A reorder can arrive while editing or before the host receives a root selection.
      if (currentViewId === message.viewId && context.status === state.context.status &&
          (state.switching || (context.status === 'ready' && context.selectedRootId === state.context.selectedRootId))) {
        state.context = context;
        renderContextBar();
        const page = state.stack.at(-1)?.page;
        if (page?.kind === 'pending') void loadPendingPage(page, page.version === state.stateRevision ? page.cursors : []);
        if (page?.kind === 'syncChecklist') refreshChecklist(page);
        if (page?.kind === 'sessionDetail' && page.inbox && !page.restoreReload) void refreshSessionInbox(page);
        return;
      }
      resetCollaboration(context);
      currentViewId = message.viewId;
      if (context.status !== 'ready') return renderWorkspace();
      state.activeGroupId = state.activeGroupByRoot[context.selectedRootId];
      renderContextBar();
      renderNotice();
      renderCollabStats();
      void refreshCollaboration();
    }

    function mergePage(previous, incoming, key) {
      const byId = new Map(previous.map(item => [item[key], item]));
      for (const item of incoming) byId.set(item[key], item);
      return Array.from(byId.values());
    }

    function isOverviewPaging(options) {
      return options?.appendGroups || options?.appendMembers || options?.appendIndependent;
    }

    function applySnapshotData(data, options, revision) {
      const nextGroup = data.activeGroup?.group.id || data.groups[0]?.id;
      const changed = state.context.selectedRootId !== data.context.selectedRootId ||
        (state.activeGroupId && state.activeGroupId !== nextGroup);
      if (changed || data.context.status !== 'ready') {
        resetCollaboration(data.context);
        options = undefined;
      }
      state.context = data.context;
      // A revision change makes the Worker return first pages for all three lists.
      const paging = revision === state.overviewRevision && isOverviewPaging(options);
      if (!paging || options.appendGroups) {
        state.groups = mergePage(paging ? state.groups : [], data.groups, 'id');
        state.nextGroupCursor = data.nextGroupCursor;
        // An explicitly requested group may be outside the returned page.
        if (data.activeGroup && !state.groups.some(group => group.id === nextGroup)) {
          state.groups.push(data.activeGroup.group);
        }
      }
      if (!paging || options.appendIndependent) {
        state.independentSessions = paging
          ? mergePage(state.independentSessions, data.independentSessions, 'id')
          : data.independentSessions;
        state.nextIndependentCursor = data.nextIndependentCursor;
      }
      if (paging && options.appendMembers && state.activeGroup && data.activeGroup) {
        state.activeGroup = {
          ...data.activeGroup,
          members: mergePage(state.activeGroup.members, data.activeGroup.members, 'membershipId')
        };
      } else if (!paging) {
        state.activeGroup = data.activeGroup;
      }
      state.overviewRevision = revision;
      state.activeGroupId = nextGroup;
      const rootKey = data.context?.selectedRootId || 'default';
      if (state.activeGroupId) {
        state.activeGroupByRoot[rootKey] = state.activeGroupId;
      } else {
        delete state.activeGroupByRoot[rootKey];
      }
      persistUiState();
      updateTabCounts();
    }

    // A receipt may target a later page. Rebuild only as far as the previously loaded
    // members, and never append a page from a different revision or a superseded request.
    async function restoreReceiverPage(first, membershipId, serial) {
      const group = first.data?.activeGroup;
      const loaded = state.activeGroup?.members.length || 0;
      if (!first.ok || !group || group.group.id !== state.activeGroupId) return first;
      while (group.nextMemberCursor && group.members.length < loaded &&
          !group.members.some(member => member.membershipId === membershipId)) {
        const next = await sendCollab('collab.snapshot', {
          groupId: group.group.id, memberAfter: group.nextMemberCursor
        }, { expectedStateRevision: first.stateRevision });
        if (serial !== snapshotSerial || !next.ok) break;
        const page = next.data.activeGroup;
        if (next.stateRevision !== first.stateRevision || page?.group.id !== group.group.id) return next;
        if (!page.members.length) break;
        group.members.push(...page.members);
        group.nextMemberCursor = page.nextMemberCursor;
      }
      return first;
    }

    async function refreshCollaboration(options) {
      if (!currentViewId) return;
      const rootId = options?.rootId;
      const groupId = options?.groupId;
      const switching = rootId || (groupId && groupId !== state.activeGroupId);
      if (state.switching) return;
      if (switching) {
        resetCollaboration({ ...state.context, selectedRootId: rootId || state.context.selectedRootId });
        state.switching = true;
        renderContextBar();
        renderNotice();
        renderCollabStats();
        collabMain.append(element('div', 'loading', '正在切换协作范围…'));
      }
      const serial = ++snapshotSerial;
      const initialContext = state.context;
      const baseline = isOverviewPaging(options) ? state.overviewRevision : undefined;
      let res = rootId ? await sendCollab('collab.selectRoot', { rootId }) : await sendCollab('collab.snapshot', {
        ...(options?.groupId !== undefined ? { groupId: options.groupId } : state.activeGroupId ? { groupId: state.activeGroupId } : {}),
        ...(options?.groupAfter ? { groupAfter: options.groupAfter } : {}),
        ...(options?.memberAfter ? { memberAfter: options.memberAfter } : {}),
        ...(options?.independentAfter ? { independentAfter: options.independentAfter } : {})
      }, { expectedStateRevision: baseline });
      if (serial !== snapshotSerial) return;
      if (rootId && res.nextViewId) currentViewId = res.nextViewId;
      const checklist = state.stack.at(-1)?.page;
      const keepReceiver = options?.keepReceiver ?? (checklist?.kind === 'syncChecklist' &&
        !checklist.targetMember && !isOverviewPaging(options) && checklist.receiver?.membershipId);
      if (keepReceiver) {
        res = await restoreReceiverPage(res, keepReceiver, serial);
        if (serial !== snapshotSerial) return;
      }
      state.switching = false;
      const context = res.data?.context;
      if (context && initialContext !== state.context) {
        // A newer init already supplied the current root order and labels.
        context.roots = state.context.roots;
        context.projectLabel = context.roots.find(root => root.id === context.selectedRootId)?.label;
      }
      const sameGroup = state.activeGroupId === res.data?.activeGroup?.group.id;
      if (res.ok && sameGroup && context.status === 'ready' && res.stateRevision < state.stateRevision) return;
      const searchExpired = state.revisionSearch && (!res.ok || state.revisionSearch.version !== res.stateRevision);
      const expired = searchExpired || revisionAccessLost(res) ||
        state.stack.some(({ page }) => revisionPageExpired(page, res.ok ? res.stateRevision : undefined));
      if (expired) {
        const current = state.stack.at(-1)?.page;
        // A new snapshot may repeat the query, never its cursor or an open result.
        discardRevisionHistory(res.ok);
        if (res.ok && current?.kind === 'revisionTimeline' && !searchExpired) {
          // Recheck the anchor. applySnapshotData will discard this page too if the project or group changed.
          state.stack.push({ page: { kind: current.kind, groupId: current.groupId, seq: current.seq, version: res.stateRevision } });
        } else if (res.ok && current && (current.kind === 'revisionDetail' || versionedRevisionPage(current))) {
          setNotice('warn', '修订已更新', '请重新打开修订，核对最新内容。');
        }
      }
      if (!res.ok || (hasDraft() && context?.status === 'unavailable' &&
          context.selectedRootId === state.context.selectedRootId)) {
        setNotice('error', '协作状态读取失败', res.error?.message || context?.error?.message || '请重试。');
        if (switching) return refreshCollaboration();
        const page = state.stack.at(-1)?.page;
        if (page?.kind === 'pending') return invalidatePending(page);
        if (page?.kind === 'syncChecklist') page.receiver = undefined;
        if (!hasDraft() || page?.kind === 'revisionLabels' || page?.kind === 'publish') renderWorkspace();
        return;
      }
      const changedVersion = res.stateRevision !== state.stateRevision;
      applySnapshotData(res.data, options, res.stateRevision);
      state.stateRevision = res.stateRevision;
      if (state.revisionsVersion !== undefined && state.revisionsVersion !== state.stateRevision) {
        clearRevisionList();
        updateMemoryRows?.();
      }
      if (baseline !== undefined && baseline !== res.stateRevision && context.status === 'ready') {
        setNotice('warn', '协作数据已更新', '已从第一页重新加载协作组、成员和独立会话。');
      }
      const page = state.stack.at(-1)?.page;
      if (page?.kind === 'memoryTransfer' || (page?.kind === 'revisionLabels' && page.stale) ||
          (page?.kind === 'publish' && (page.stale || changedVersion))) return renderWorkspace();
      if (page?.kind === 'pending') {
        page.pending = undefined;
        return renderWorkspace();
      }
      if (page?.kind === 'syncChecklist' && (!options?.skipRevisions ||
          (page.receiver?.revision !== undefined && page.receiver.revision !== res.stateRevision))) {
        return refreshChecklist(page);
      }
      if (page?.kind === 'sessionDetail' && page.inbox && !page.restoreReload && !options?.skipRevisions) {
        void refreshSessionInbox(page);
      }
      if (page?.kind === 'manageGroup' && page.revision !== state.overviewRevision) {
        // Revoke even a confirmation waiting for the draft-discard prompt.
        if (!page.stale) state.pendingSwitch = null;
        renderWorkspace();
        return;
      }
      if (options?.appendGroups && state.context.status === 'ready' && sameGroup) {
        const target = document.getElementById('session-group-target');
        if (target) fillGroupOptions(target, target.value, state.stack.at(-1)?.page.detail?.membership?.groupId);
        if (baseline === res.stateRevision) {
          renderContextBar();
          return;
        }
      }
      // Only these two forms mirror every field into the page as the user types.
      if (options?.pickerPage && options.pickerPage === state.stack.at(-1)?.page) {
        renderWorkspace();
        return;
      }
      if (hasDraft() || (options?.preserveEditing && isEditingInCollabMain())) {
        renderContextBar();
        renderCollabStats();
        return;
      }
      if (state.tab === 'memory' && state.activeGroupId && !options?.skipRevisions) {
        if (expired || state.revisionSearch?.failed) renderWorkspace();
        else {
          renderContextBar();
          renderCollabStats();
        }
        await loadRevisions(false);
        return;
      }
      renderWorkspace();
    }

    function isEditingInCollabMain() {
      if (state.stack.length === 0) return false;
      const active = document.activeElement;
      if (!active || !collabMain.contains(active)) return false;
      return active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT';
    }

    async function loadRevisions(append) {
      if (!state.activeGroupId) {
        clearRevisions();
        renderWorkspace();
        return;
      }
      const groupId = state.activeGroupId;
      const serial = ++revisionSerial;
      const res = await sendCollab('collab.listRevisions', {
        groupId,
        ...(append && state.revisionsCursor ? { beforeSeq: state.revisionsCursor } : {})
      });
      if (serial !== revisionSerial || groupId !== state.activeGroupId) return;
      if (res.ok && res.stateRevision < state.stateRevision) return;
      if ((res.ok && (res.stateRevision !== state.stateRevision ||
          res.data.revisions.some(rev => rev.groupId !== groupId))) || revisionAccessLost(res)) {
        return invalidateRevisionSearch('共享记忆已失效', res.ok && res.stateRevision > state.stateRevision);
      }
      if (!res.ok) {
        setNotice('error', '读取共享记忆失败', res.error?.message || '');
      } else {
        state.revisions = append && state.revisionsVersion === res.stateRevision
          ? state.revisions.concat(res.data.revisions) : res.data.revisions;
        state.revisionsVersion = res.stateRevision;
        state.revisionsCursor = res.data.nextCursor;
      }
      if (state.tab === 'memory' && !state.stack.length && !state.revisionSearch) {
        if (updateMemoryRows) updateMemoryRows();
        else renderWorkspace();
      }
    }

    function updateTabCounts() {
      const sessionsTab = document.getElementById('tab-sessions');
      const memoryTab = document.getElementById('tab-memory');
      const memberCount = state.activeGroup?.memberCount || 0;
      const activeRevs = state.activeGroup ? state.activeGroup.activeRevisionCount : 0;
      sessionsTab.textContent = memberCount > 0 ? '会话 ' + memberCount : '会话';
      memoryTab.textContent = activeRevs > 0 ? '共享记忆 ' + activeRevs : '共享记忆';
    }

    function fillGroupOptions(select, selectedId, excludedId) {
      select.replaceChildren();
      for (const group of state.groups) {
        if (group.id === excludedId) continue;
        const opt = element('option', undefined, group.name);
        opt.value = group.id;
        opt.selected = group.id === selectedId;
        select.append(opt);
      }
    }

    function memberPageButton(overview, pickerPage) {
      const more = element('button', 'secondary-button', '加载更多成员');
      more.type = 'button';
      more.id = 'btn-more-members';
      more.addEventListener('click', () => {
        if (overview.group.id !== state.activeGroupId || !state.activeGroup?.nextMemberCursor) return;
        void refreshCollaboration({
          groupId: overview.group.id, memberAfter: state.activeGroup.nextMemberCursor,
          appendMembers: true, skipRevisions: true, pickerPage
        });
      });
      return more;
    }

    function independentPageButton(pickerPage) {
      const more = element('button', 'secondary-button', '加载更多独立会话');
      more.id = 'btn-more-independent';
      more.type = 'button';
      more.addEventListener('click', () => void refreshCollaboration({
        independentAfter: state.nextIndependentCursor, appendIndependent: true, skipRevisions: true, pickerPage
      }));
      return more;
    }

    function manageGroupPage(draftName) {
      return { kind: 'manageGroup', group: state.activeGroup.group, revision: state.overviewRevision,
        confirmDelete: false, draftName };
    }

    function renderContextBar() {
      contextBar.replaceChildren();
      const ctx = state.context;
      const row = element('div', 'context-row');

      if (ctx.roots && ctx.roots.length > 1) {
        const rootSelect = element('select', 'select-input');
        rootSelect.disabled = state.switching;
        rootSelect.setAttribute('aria-label', '选择项目工作区');
        if (!ctx.selectedRootId) {
          const placeholder = element('option', undefined, '选择项目工作区...');
          placeholder.value = '';
          rootSelect.append(placeholder);
        }
        for (const root of ctx.roots) {
          const opt = element('option', undefined, root.label);
          opt.value = root.id;
          if (root.id === ctx.selectedRootId) opt.selected = true;
          rootSelect.append(opt);
        }
        rootSelect.addEventListener('change', () => {
          const nextRoot = rootSelect.value;
          if (!nextRoot || nextRoot === state.context.selectedRootId) return;
          requestContextChange(() => refreshCollaboration({ rootId: nextRoot }));
        });
        row.append(rootSelect);
      } else if (ctx.projectLabel) {
        row.append(element('span', 'tag', ctx.projectLabel));
      }

      if (ctx.status === 'ready' && !state.switching) {
        if (state.groups.length > 0) {
          const groupSelect = element('select', 'select-input');
          groupSelect.setAttribute('aria-label', '选择协作组');
          fillGroupOptions(groupSelect, state.activeGroupId);
          groupSelect.addEventListener('change', () => {
            const nextGroupId = groupSelect.value;
            if (!nextGroupId || nextGroupId === state.activeGroupId) return;
            requestContextChange(() => refreshCollaboration({ groupId: nextGroupId }));
          });
          row.append(groupSelect);
          if (state.nextGroupCursor) {
            const more = element('button', 'link-button', '加载更多协作组');
            more.id = 'btn-more-groups';
            more.type = 'button';
            more.addEventListener('click', () => void refreshCollaboration({
              groupAfter: state.nextGroupCursor, appendGroups: true, skipRevisions: true
            }));
            row.append(more);
          }
        }
        if (state.activeGroup) {
          const manageBtn = element('button', 'secondary-button', '管理');
          manageBtn.id = 'btn-manage-group-top';
          manageBtn.type = 'button';
          manageBtn.title = '重命名或删除当前协作组';
          manageBtn.setAttribute('aria-label', '管理当前协作组');
          manageBtn.addEventListener('click', () => pushPage(manageGroupPage(), manageBtn));
          row.append(manageBtn);
        }
        const addGroupBtn = element('button', 'secondary-button', '+ 组');
        addGroupBtn.id = 'btn-new-group-top';
        addGroupBtn.type = 'button';
        addGroupBtn.title = '新建协作组';
        addGroupBtn.setAttribute('aria-label', '新建协作组');
        addGroupBtn.addEventListener('click', () => pushPage({ kind: 'createGroup' }, addGroupBtn));
        row.append(addGroupBtn);
      }

      if (row.childNodes.length > 0) contextBar.append(row);

      if (state.pendingSwitch) {
        const confirmBox = element('div', 'banner warn');
        confirmBox.append(
          element('div', 'banner-title', '当前表单有未保存草稿'),
          element('div', undefined, '离开会丢弃未保存的修改。可继续编辑并保存后再离开。')
        );
        const actions = element('div', 'btn-row');
        const discard = element('button', 'secondary-button danger', '放弃草稿并继续');
        discard.id = 'btn-discard-draft';
        discard.type = 'button';
        discard.addEventListener('click', () => {
          const run = state.pendingSwitch;
          if (!run) return;
          state.pendingSwitch = null;
          state.draftDirty = false;
          const page = state.stack.at(-1)?.page;
          if (page) {
            delete page.blockerDraft;
            delete page.draftName;
            delete page.draft;
          }
          renderContextBar();
          run();
        });
        const keep = element('button', 'secondary-button', '继续编辑');
        keep.id = 'btn-keep-draft';
        keep.type = 'button';
        keep.addEventListener('click', () => {
          state.pendingSwitch = null;
          renderContextBar();
        });
        actions.append(discard, keep);
        confirmBox.append(actions);
        contextBar.append(confirmBox);
      }
    }

    function renderBlockedContext(ctx) {
      const card = element('section', 'section');
      const empty = element('div', 'empty');
      if (ctx.status === 'untrusted') {
        empty.append(
          element('h2', 'empty-title', '工作区未受信任，协作已暂停'),
          element('p', 'empty-copy', '受限模式下 Extensor 不会打开项目协作库或读取外部工具数据。原本地用量入口仍可在「统计」页签查看。')
        );
      } else if (ctx.status === 'no_project') {
        empty.append(
          element('h2', 'empty-title', '打开项目后可建立协作组'),
          element('p', 'empty-copy', '当前没有已打开的本地工作区根目录。协作功能需要绑定明确的项目根；本地用量仍可在「统计」页签查看。')
        );
      } else if (ctx.status === 'select_root') {
        empty.append(
          element('h2', 'empty-title', '请先选择项目根目录'),
          element('p', 'empty-copy', '多根工作区需要明确选定一个本地目录作为协作项目边界。')
        );
        const list = element('div', 'btn-row');
        for (const root of ctx.roots) {
          const btn = element('button', 'primary-button', root.label);
          btn.type = 'button';
          btn.addEventListener('click', () => void refreshCollaboration({ rootId: root.id }));
          list.append(btn);
        }
        empty.append(list);
      } else {
        empty.append(
          element('h2', 'empty-title', '本地协作存储暂不可用'),
          element('p', 'empty-copy', ctx.error?.message || '无法打开项目协作数据库，原库文件已保留。本地用量统计仍可使用。')
        );
      }
      const actions = element('div', 'empty-actions');
      const toStats = element('button', 'secondary-button', '查看本地用量');
      toStats.type = 'button';
      toStats.addEventListener('click', () => switchTab('stats'));
      actions.append(toStats);
      if (ctx.status === 'unavailable') {
        const retryBtn = element('button', 'primary-button', '重试打开');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => void refreshCollaboration());
        actions.append(retryBtn);
      }
      empty.append(actions);
      card.append(empty);
      collabMain.append(card);
    }

    function renderCollabStats() {
      collabStatsSlot.replaceChildren();
      if (state.context.status !== 'ready' || !state.activeGroup) return;
      const counts = state.activeGroup.counts;
      const sec = section('协作同步进度 · ' + state.activeGroup.group.name, '当前订阅分母');
      const body = element('div', 'card-body');
      if (counts.total === 0) {
        body.append(element('div', 'field-hint', '暂无可分发项（当前订阅范围，不随下方用量日期或范围变化）。'));
      } else {
        body.append(
          element('div', 'row-title', counts.received + ' / ' + counts.total + ' 已确认接收'),
          element('div', 'field-hint',
            '待确认 ' + counts.approval + ' · 手工可领取 ' + counts.ready + ' · 暂停接收 ' + counts.paused +
            (counts.blocked ? ' · 前置失效 ' + counts.blocked : '') + '（按手工交接资格分类，不随用量日期或范围变化）')
        );
      }
      sec.append(body);
      collabStatsSlot.append(sec);
    }

    function renderWorkspace(focusHeading) {
      clearCollabMain();
      if (state.revisionsVersion !== undefined && state.revisionsVersion !== state.stateRevision) clearRevisionList();
      if (state.activeGroup && state.overviewRevision !== undefined && state.overviewRevision !== state.stateRevision) {
        state.activeGroup.recentRevisions = [];
      }
      if ((state.revisionSearch && state.revisionSearch.version !== state.stateRevision) ||
          state.stack.some(({ page }) => revisionPageExpired(page, state.stateRevision))) discardRevisionHistory(true);
      if (!hasDraft()) state.pendingSwitch = null;
      renderContextBar();
      renderNotice();
      renderCollabStats();

      if (state.tab === 'stats' && state.stack.length === 0) {
        collabMain.classList.add('hidden');
        statsMain.classList.remove('hidden');
        return;
      }

      statsMain.classList.add('hidden');
      collabMain.classList.remove('hidden');

      if (state.stack.length > 0) {
        renderSubPage(state.stack[state.stack.length - 1].page, focusHeading);
        return;
      }
      if (state.context.status !== 'ready') {
        renderBlockedContext(state.context);
        return;
      }
      if (state.tab === 'sessions') renderSessionsHome();
      else if (state.tab === 'memory') renderMemoryHome();
    }

    function renderSubPage(page, focusHeading) {
      if (page.kind === 'createGroup') return renderCreateGroupPage(focusHeading);
      if (page.kind === 'manageGroup') return renderManageGroupPage(page, focusHeading);
      if (page.kind === 'createSession') return renderCreateSessionPage(page, focusHeading);
      if (page.kind === 'sessionDetail') return renderSessionDetailPage(page, focusHeading);
      if (page.kind === 'pending') return renderPendingPage(page, focusHeading);
      if (page.kind === 'publish') return renderPublishPage(page, focusHeading);
      if (page.kind === 'syncChecklist') return renderSyncChecklistPage(page, focusHeading);
      if (page.kind === 'revisionTimeline') return renderRevisionTimelinePage(page, focusHeading);
      if (page.kind === 'revisionInsights') return renderRevisionInsightsPage(page, focusHeading);
      if (page.kind === 'memoryTransfer') {
        visibleTransfer = page;
        return renderMemoryTransferPage(page, focusHeading);
      }
      if (page.kind === 'revisionLabels') return renderRevisionLabelsPage(page, focusHeading);
      if (page.kind === 'revisionDetail') return renderRevisionDetailPage(page, focusHeading);
      if (page.kind === 'restorePreview') return renderRestorePreviewPage(page, focusHeading);
      if (page.kind === 'handoffTool') return renderHandoffToolPage(page, focusHeading);
    }
`;
