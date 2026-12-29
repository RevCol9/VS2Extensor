import { localizedScript } from './localized-script.mjs';

export const collabInsightsPagesScript = localizedScript(t => `
    const revisionInsights = {
      diff: [${t('比较版本', 'Compare versions')}, 'collab.getRevisionDiff'],
      graph: [${t('前置及下游', 'Prerequisites and dependents')}, 'collab.getRevisionGraph'],
      impact: [${t('影响分析', 'Impact analysis')}, 'collab.getRevisionImpact']
    };

    function insightScope(groupId, version) {
      return !state.switching && state.context.status === 'ready' &&
        groupId === state.activeGroupId && version === state.stateRevision;
    }

    function revisionInsightActions(actions, page) {
      const { revision, version } = page;
      const { groupId, seq } = revision;
      if (typeof revision.body !== 'string' || !revision.body) return;
      for (const [mode, [label]] of Object.entries(revisionInsights)) {
        const open = button => {
          if (state.stack.at(-1)?.page !== page || page.revision !== revision || !revision.body || page.saving ||
              page.version !== version || !insightScope(groupId, version)) return;
          if (hasDraft()) return requestNavigation(() => open(button));
          page.confirmAction = null;
          page.loadingRequest = undefined;
          pushPage({ kind: 'revisionInsights', groupId, seq, version, mode, trail: [] }, button);
        };
        actions.append(revisionButton('btn-revision-' + mode, label, open));
      }
    }

    function leaveRevisionInsights(page) {
      if (state.stack.at(-1)?.page !== page) return;
      page.view = undefined;
      state.stack.pop();
      discardRevisionHistory();
      setNotice('warn', ${t('修订已变化或无法查看', 'Revision changed or is unavailable')}, ${t('请重新打开可见的修订。', 'Reopen a visible revision.')});
      renderWorkspace();
      if (state.context.status === 'ready' && !state.switching) void refreshCollaboration();
    }

    function validInsightData(mode, view, data) {
      const seq = n => Number.isSafeInteger(n) && n > 0;
      const entry = (item, fields) => seq(item?.seq) && typeof item.title === 'string' && item.title.length <= 64 &&
        Object.keys(item).every(key => key === 'seq' || key === 'title' || fields.includes(key));
      if (!data || (data.unavailable !== undefined && data.unavailable !== true)) return false;
      if (mode === 'diff') {
        const version = item => entry(item, ['body']) && typeof item.body === 'string' &&
          item.body.length > 0 && item.body.length <= 800;
        return version(data.after) && data.after.seq === view.seq &&
          (data.hiddenPrerequisites === undefined || data.hiddenPrerequisites === true) &&
          (data.before === undefined || (!data.unavailable && version(data.before) && data.before.seq < view.seq)) &&
          [data.added, data.removed].every(list => Array.isArray(list) && list.every(item => entry(item, [])));
      }
      return (data.nextSeq === undefined || seq(data.nextSeq)) && Array.isArray(data.items) && data.items.every(item => {
        if (typeof item?.topic !== 'string') return false;
        if (mode === 'graph') return entry(item, ['topic', 'status', 'blocked']) &&
          (item.blocked === undefined || (item.blocked === true && item.status === 'active')) &&
          ['active', 'review', 'replaced', 'withdrawn'].includes(item.status) &&
          (view.direction === 'up' ? item.seq < view.seq : item.seq > view.seq);
        return entry(item, ['topic', 'memberCount', 'members']) && Number.isSafeInteger(item.memberCount) &&
          Array.isArray(item.members) && item.members.length <= Math.min(5, item.memberCount) &&
          item.members.every(member => typeof member?.name === 'string' && typeof member.sessionId === 'string');
      });
    }

    async function loadRevisionInsight(page, seq, direction = 'up', cursors = []) {
      if (state.stack.at(-1)?.page !== page) return;
      const { groupId, version, mode } = page;
      if (!insightScope(groupId, version)) return leaveRevisionInsights(page);
      const first = !page.view;
      const view = page.view = { seq, direction, cursors };
      if (!first) renderWorkspace(true);
      const afterSeq = cursors.at(-1);
      const res = await sendCollab(revisionInsights[mode][1], {
        groupId, seq, ...(mode === 'graph' && { direction }), ...(afterSeq && { afterSeq })
      }, { expectedStateRevision: version });
      if (page.view !== view) return;
      if (state.stack.at(-1)?.page !== page) {
        // A temporary subpage can cover a pending read. Recheck the anchor on return.
        page.view = undefined;
        page.trail = [];
        return;
      }
      const data = res.data?.[mode];
      if (!insightScope(groupId, version) || page.version !== version || page.groupId !== groupId ||
          !res.ok || res.stateRevision !== version || !validInsightData(mode, view, data)) {
        return leaveRevisionInsights(page);
      }
      view.data = data;
      renderWorkspace(true);
    }

    // Published bodies are bounded to 800 characters. Align repeated lines by longest common subsequence.
    function revisionLineDiff(before, after) {
      const old = before.split(/\\r\\n?|\\n/);
      const next = after.split(/\\r\\n?|\\n/);
      const lengths = Array.from({ length: old.length + 1 }, () => new Uint16Array(next.length + 1));
      for (let i = old.length - 1; i >= 0; i--) {
        for (let j = next.length - 1; j >= 0; j--) {
          lengths[i][j] = old[i] === next[j] ? 1 + lengths[i + 1][j + 1] :
            Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
      }
      const box = element('pre', 'pre-box');
      const line = (tag, prefix, text) => {
        const node = element(tag, '', prefix + text + '\\n');
        if (tag !== 'span') {
          const change = tag === 'ins' ? 'inserted' : 'removed';
          node.setAttribute('style', 'background: var(--vscode-diffEditor-' + change + 'TextBackground)');
        }
        box.append(node);
      };
      let i = 0, j = 0;
      while (i < old.length || j < next.length) {
        if (old[i] === next[j]) {
          line('span', '  ', old[i++]);
          j++;
        } else if (j === next.length || (i < old.length && lengths[i + 1][j] >= lengths[i][j + 1])) {
          line('del', '− ', old[i++]);
        } else {
          line('ins', '+ ', next[j++]);
        }
      }
      return box;
    }

    function insightDetail(page, item, label = 'v' + item.seq + ' · ' + item.title) {
      return revisionButton('insight-revision-' + item.seq, label, button => {
        if (state.stack.at(-1)?.page !== page || !insightScope(page.groupId, page.version)) return;
        return openRevisionDetail(page.groupId, item.seq, button);
      }, 'link-button row-title');
    }

    function renderRevisionDiff(page, data) {
      const { before, after, added, removed, hiddenPrerequisites, unavailable } = data;
      if (!before) {
        collabMain.append(element('div', unavailable ? 'banner warn' : 'banner',
          unavailable ? ${t('基版不可见，无法比较标题、正文和前置。', 'The base revision is hidden. Title, text and prerequisites cannot be compared.')} : ${t('这次发布没有基版。', 'This revision has no base.')}));
      }
      const card = section(before ? 'v' + before.seq + ' → v' + after.seq : 'v' + after.seq,
        before ? ${t('− 移除  ·  + 新增', '− Removed · + Added')} : ${t('当前修订', 'Current revision')});
      const body = element('div', 'card-body');
      for (const [key, label] of [['title', ${t('标题', 'Title')}], ['body', ${t('正文', 'Body')}]]) {
        const same = before && before[key] === after[key];
        body.append(element('div', 'row-title', label + (same ? ${t('未变', 'Unchanged')} : '')),
          before && !same ? revisionLineDiff(before[key], after[key]) : element('pre', 'pre-box', after[key]));
      }
      card.append(body);
      collabMain.append(card);
      if (unavailable) return;
      const list = section(${t('直接前置', 'Direct prerequisites')});
      for (const [items, label, style] of [[removed, ${t('移除', 'Removed')}, 'critical'], [added, ${t('新增', 'Added')}, 'ok']]) {
        for (const item of items) {
          const row = element('div', 'static-row pending-row');
          const head = element('div', 'row-head');
          head.append(element('span', 'tag ' + style, label), insightDetail(page, item));
          row.append(head);
          list.append(row);
        }
      }
      if (hiddenPrerequisites) list.append(element('div', 'banner warn', ${t('部分前置缺失或不可见。', 'Some prerequisites are missing or hidden.')}));
      else if (!added.length && !removed.length) {
        list.append(element('div', 'card-body field-hint', before ? ${t('前置未变。', 'Prerequisites unchanged.')} : ${t('没有直接前置。', 'No direct prerequisites.')}));
      }
      collabMain.append(list);
    }

    function graphControls(page, view) {
      const controls = element('div', 'btn-row');
      const tabs = element('div', 'segmented');
      tabs.setAttribute('role', 'group');
      tabs.setAttribute('aria-label', ${t('依赖方向', 'Dependency direction')});
      for (const [direction, label] of [['up', ${t('上游前置', 'Upstream prerequisites')}], ['down', ${t('下游依赖', 'Downstream dependents')}]]) {
        const button = revisionButton('btn-graph-' + direction, label,
          () => loadRevisionInsight(page, view.seq, direction), 'scope-button');
        button.setAttribute('aria-pressed', String(view.direction === direction));
        button.disabled = view.direction === direction;
        tabs.append(button);
      }
      controls.append(tabs);
      const parent = page.trail.at(-1);
      if (parent) {
        controls.append(revisionButton('btn-graph-parent', ${t('上一级 v', 'Back to v')} + parent.seq, () => {
          page.trail.pop();
          return loadRevisionInsight(page, parent.seq, parent.direction, parent.cursors);
        }, 'link-button'));
        if (view.data) controls.append(insightDetail(page, view, ${t('查看 v', 'View v')} + view.seq));
      }
      collabMain.append(controls);
    }

    function renderRelatedRevisions(page, view) {
      const { seq, direction, data, cursors } = view;
      const graph = page.mode === 'graph';
      const title = graph ? (direction === 'up' ? ${t('直接前置', 'Direct prerequisites')} : ${t('直接依赖项', 'Direct dependencies')}) : ${t('受影响的现行约定', 'Affected active agreements')};
      const list = section(title, 'v' + seq);
      if (!graph) {
        list.append(element('div', 'card-body field-hint',
          ${t('沿依赖逐层追踪。如本修订替代了旧版，也检查直接基版的下游。按当前订阅列出待核实成员，排除作者。不会修改依赖或回执。', 'Trace dependencies one level at a time, including dependents of the immediate base version. Review current subscribers other than the author. This view leaves dependencies and receipts unchanged.')}));
      }
      for (const item of data.items) {
        const row = element('div', 'static-row pending-row');
        const head = element('div', 'row-head');
        head.append(insightDetail(page, item));
        row.append(head, element('div', 'row-sub', topicLabel(item.topic)));
        if (graph) {
          const active = item.status === 'active' && !item.blocked;
          head.append(element('span', active ? 'tag ok' : 'tag critical',
            item.blocked ? ${t('前置失效', 'Invalid prerequisite')} : revisionStatusLabel(item.status)));
          const nav = element('div', 'btn-row');
          nav.append(revisionButton('graph-focus-' + item.seq, ${t('以 v', 'Centered on v')} + item.seq + ${t(' 为中心', '')}, () => {
            page.trail.push({ seq, direction, cursors });
            return loadRevisionInsight(page, item.seq, direction);
          }));
          row.append(nav);
        } else {
          head.append(element('span', 'tag' + (item.memberCount ? ' critical' : ''), ${t('待核实 ', 'To verify · ')} + countWithUnit(item.memberCount, ${t(' 人', ' member')})));
          const names = item.members.map(member => member.name + ' #' + shortId(member.sessionId));
          if (names.length) row.append(element('div', 'row-sub timeline-source',
            names.join(${t('、', ', ')}) + (item.memberCount > names.length ? ${t(' 等', ' and more')} : '')));
        }
        list.append(row);
      }
      if (data.unavailable) list.append(element('div', 'banner warn', ${t('部分关联修订缺失或不可见。', 'Some linked revisions are missing or hidden.')}));
      else if (!data.items.length) list.append(element('div', 'card-body field-hint', ${t('未找到', 'No results for ')} + title + ${t('。', '.')}));
      if (cursors.length || data.nextSeq) {
        const nav = element('div', 'card-body');
        nav.append(revisionPager(page.mode, cursors, data.nextSeq, next => loadRevisionInsight(page, seq, direction, next)));
        list.append(nav);
      }
      collabMain.append(list);
    }

    function renderRevisionInsightsPage(page, focusHeading) {
      if (state.stack.at(-1)?.page !== page) return;
      if (!insightScope(page.groupId, page.version)) return leaveRevisionInsights(page);
      if (!page.view) void loadRevisionInsight(page, page.seq);
      const view = page.view;
      collabMain.append(pageHeader('v' + view.seq + ' · ' + revisionInsights[page.mode][0], focusHeading));
      if (page.mode === 'graph') graphControls(page, view);
      if (!view.data) {
        const loading = element('div', 'loading', ${t('正在读取…', 'Loading…')});
        loading.setAttribute('role', 'status');
        collabMain.append(loading);
      } else if (page.mode === 'diff') renderRevisionDiff(page, view.data);
      else renderRelatedRevisions(page, view);
    }
`);

export const COLLAB_INSIGHTS_PAGES_SCRIPT = /* @__PURE__ */ collabInsightsPagesScript();
