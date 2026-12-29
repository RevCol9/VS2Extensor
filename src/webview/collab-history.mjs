import { localizedScript } from './localized-script.mjs';

export const collabHistoryScript = localizedScript(t => `
    const historyAgents = new Map([
      ['codex', 'Codex'], ['claude-code', 'Claude Code'], ['antigravity-app', 'Antigravity'], ['agy', 'agy CLI']
    ]);
    const historyNotices = {
      unsupported: ${t('暂不支持此记录格式，无法预览。仍可手工创建档案。', 'This history format is not supported. You can still create a profile manually.')},
      unavailable: ${t('无法读取此来源，请检查本机目录与访问权限。', 'Cannot read this source. Check the local folder and permissions.')},
      metadata: ${t('仅读到会话信息，没有可预览的消息正文。请在原工具中查看对话。', 'Only session information is available. Open the original tool to read the messages.')},
      incomplete: ${t('仅显示可核实的记录，部分内容无法读取。', 'Some records could not be read. Only verified entries are shown.')}
    };
    const historyReadErrors = {
      INVALID_STATE: ${t('历史记录已变化、无法核实或选择已过期。请刷新目录并重新选择。', 'The history changed, could not be verified or your selection expired. Refresh the list and select the session again.')},
      NOT_AUTHORIZED: ${t('只能在受信任的本机项目中查看历史。', 'Open a trusted local project to view session history.')},
      UNTRUSTED: ${t('请先确认工作区可信，再查看历史。', 'Check workspace trust before viewing history.')}
    };

    function historyCurrent(page) {
      return state.stack.at(-1)?.page === page && state.context.status === 'ready';
    }

    function otherHistoryProject(item) {
      return item.unavailableReason === 'other-project';
    }

    async function readHistoryPage(page, cursors, refresh = false) {
      const preview = page.kind === 'historyPreview';
      const cursor = cursors.at(-1);
      const loading = page.loading = {};
      page.data = page.error = undefined;
      page.cursors = cursors;
      renderWorkspace();
      const payload = preview
        ? { ref: page.item.ref, ...(otherHistoryProject(page.item) && { crossProject: true }) }
        : { agent: page.agent, ...(refresh ? { refresh } : {}) };
      const res = await sendCollab(preview ? 'collab.previewHistory' : 'collab.listHistory',
        { ...payload, ...(cursor ? { cursor } : {}) });
      if (page.loading !== loading || !historyCurrent(page)) return;
      // Only a fresh directory carries current links. A message page cannot rebase a saved selection.
      if (!preview && res.ok && res.stateRevision > state.stateRevision) {
        await refreshCollaboration();
        if (page.loading !== loading || !historyCurrent(page)) return;
      }
      page.loading = undefined;
      if (preview && !res.ok && res.error?.code === 'CANCELLED') {
        popPage();
        announce(${t('已取消预览。', 'Preview cancelled.')});
        return;
      }
      if (!res.ok || res.stateRevision !== state.stateRevision || (preview && page.version !== res.stateRevision)) {
        page.error = historyReadErrors[res.error?.code] || res.error?.message ||
          ${t('协作数据有变化，请更新目录后重试。', 'Collaboration data changed. Refresh the list and try again.')};
      } else {
        page.data = res.data;
        page.version = res.stateRevision;
      }
      renderWorkspace(true);
      announce(page.error || historyNotices[page.data?.notice] ||
        (preview ? ${t('已加载消息', 'Messages loaded')} : ${t('已加载历史会话', 'Session history loaded')}));
    }

    function historyStatus(page) {
      if (page.loading) collabMain.append(element('div', 'loading', ${t('正在读取本机历史…', 'Reading local history…')}));
      if (page.error) collabMain.append(element('div', 'banner warn', page.error));
      if (!page.data) return false;
      if (page.version !== state.stateRevision) {
        page.data = undefined;
        page.error = ${t('协作数据已更新，请刷新历史会话。', 'Collaboration has changed. Refresh session history.')};
        collabMain.append(element('div', 'banner warn', page.error));
        return false;
      }
      const notice = historyNotices[page.data.notice];
      if (notice) collabMain.append(element('div', 'banner warn', notice));
      return true;
    }

    function historyProjectButton(page, { item, index }) {
      const inWorkspace = item.rootId && state.context.roots.some(r => r.id === item.rootId);
      const label = inWorkspace ? ${t('切换到此项目', 'Switch to this project')} : ${t('打开原项目', 'Open original project')};
      const button = inWorkspace
        ? revisionButton('history-switch-' + index, label,
          () => requestContextChange(() => refreshCollaboration({ rootId: item.rootId })), 'link-button')
        : revisionButton('history-open-' + index, label, async trigger => {
          trigger.disabled = true;
          setNotice(null);
          const res = await sendCollab('collab.openHistoryProject', { ref: item.ref });
          if (!trigger.isConnected || !historyCurrent(page)) return;
          trigger.disabled = false;
          if (res.ok) {
            setNotice('ok', ${t('已请求在新窗口打开原项目', 'Requested a new window for the original project')},
              ${t('在新窗口打开「会话 → 历史会话」，选择相同来源即可查找对话。', 'In the new window, go to Sessions → Session history and select the same source.')});
          } else if (res.error?.code === 'CANCELLED') {
            trigger.focus();
            announce(${t('已取消打开原项目。', 'Opening the project was cancelled.')});
          } else {
            setNotice('warn', ${t('无法打开原项目', 'Could not open the original project')},
              historyReadErrors[res.error?.code] || ${t('请确认文件夹仍然存在，然后重试。', 'Check that the folder still exists and try again.')});
          }
        }, 'link-button');
      button.setAttribute('aria-label', label + ' · ' + item.projectLabel);
      if (!inWorkspace) button.title = ${t('在新的 VS Code 窗口打开', 'Open in a new VS Code window')};
      return button;
    }

    function renderHistory(page, focusHeading) {
      collabMain.append(pageHeader(${t('历史会话', 'Session history')}, focusHeading));
      const sources = element('div', 'history-sources');
      sources.setAttribute('role', 'group');
      sources.setAttribute('aria-label', ${t('会话来源', 'Session source')});
      for (const [agent, name] of historyAgents) {
        const button = revisionButton('history-agent-' + agent, name, () => {
          page.agent = agent;
          return readHistoryPage(page, []);
        }, 'history-source');
        button.setAttribute('aria-pressed', String(page.agent === agent));
        sources.append(button);
      }
      collabMain.append(sources);
      if (!page.agent) {
        collabMain.append(element('p', 'empty-copy', ${t('选择一个工具，按项目查找本机对话。加入协作组和分享摘录都需要你确认。', 'Choose a tool to browse local chats by project. You decide which sessions to add and which excerpts to share.')}));
        return;
      }
      const toolbar = element('div', 'row-head');
      toolbar.append(element('span', 'field-hint', ${t('按最近活动排序', 'Most recent first')}),
        revisionButton('history-refresh', ${t('刷新目录', 'Refresh list')}, () => readHistoryPage(page, [], true), 'link-button'));
      collabMain.append(toolbar);
      if (!historyStatus(page)) return;
      const { items, nextCursor, notice } = page.data;
      if (!items.length && !notice) collabMain.append(element('p', 'empty-copy', ${t('没有找到本机会话。', 'No local sessions found.')}));
      const groups = new Map();
      const unavailable = [];
      for (const [index, item] of items.entries()) {
        if (item.unavailableReason && !otherHistoryProject(item)) {
          unavailable.push({ item, index });
          continue;
        }
        if (!groups.has(item.projectLabel)) groups.set(item.projectLabel, []);
        groups.get(item.projectLabel).push({ item, index });
      }
      // List actionable projects first, preserving the host indexes for focus restoration.
      if (unavailable.length) groups.set(null, unavailable);
      for (const [project, rows] of groups) {
        const blocked = project === null;
        const title = blocked ? ${t('暂时无法预览', 'Preview unavailable')} : project;
        const group = section(title, String(rows.length));
        group.classList.add('history-project');
        group.setAttribute('aria-label', title);
        if (blocked) group.classList.add('history-unavailable');
        const external = rows.find(({ item }) => otherHistoryProject(item));
        if (external) group.firstChild.append(historyProjectButton(page, external));
        const list = element('div', 'row-list');
        for (const { item, index } of rows) {
          const row = blocked ? element('div', 'static-row history-row') : revisionButton('history-item-' + index, '', button => {
            const preview = { kind: 'historyPreview', item, version: page.version };
            setNotice(null);
            pushPage(preview, button);
            return readHistoryPage(preview, []);
          }, 'list-row history-row');
          const head = element('span', 'history-row-head');
          head.append(element('span', 'row-title', item.title));
          if (!blocked) head.append(element('span', 'history-preview-action', otherHistoryProject(item)
            ? ${t('跨项目预览', 'Preview across projects')} : ${t('预览', 'Preview')}));
          const meta = element('span', 'history-meta');
          meta.append(element('span', undefined, formatTime(item.updatedAt, true)), element('bdi', 'history-id', item.identityLabel));
          row.append(head, meta);
          if (blocked) {
            const reason = item.unavailableReason === 'unsupported' ? historyNotices.unsupported
              : item.unavailableReason === 'conflict' ? ${t('会话身份或项目归属冲突。请在原工具中核对后刷新目录。', 'Conflicting session IDs or projects. Check the original tool, then refresh the list.')}
                : ${t('无法核实项目归属。请在原工具中查看这条对话。', 'Could not verify the project. View this chat in the original tool.')};
            row.append(element('span', 'history-reason', reason));
          } else if (item.linked) {
            const link = item.linked;
            const status = link.historyLinked ? ${t('已关联', 'Linked')} + ' · ' + (link.groupName || ${t('独立档案', 'Independent profile')})
              : ${t('可复用已有档案', 'Existing profile available')};
            row.append(element('span', 'history-linked', status));
          }
          list.append(row);
        }
        group.append(list);
        collabMain.append(group);
      }
      if (nextCursor || page.cursors.length) collabMain.append(revisionPager('history', page.cursors, nextCursor,
        cursors => readHistoryPage(page, cursors)));
    }

    function historyIdentity(item, joining = false) {
      const card = element('div', 'history-identity');
      const meta = element('div', 'history-meta');
      meta.append(element('span', undefined, historyAgents.get(item.agent)), element('bdi', 'history-id', item.identityLabel));
      card.append(element('div', 'banner-title', item.title),
        meta, element('div', 'field-hint', item.projectLabel));
      if (!joining && otherHistoryProject(item)) {
        card.append(element('div', 'history-target', ${t('跨项目预览 · 当前项目 ', 'Cross-project preview · Current project ')} +
          state.context.projectLabel));
      }
      return card;
    }

    function renderHistoryPreview(page, focusHeading) {
      collabMain.append(pageHeader(${t('历史消息', 'Past messages')}, focusHeading), historyIdentity(page.item));
      if (!page.data && !page.loading && !page.error) {
        collabMain.append(revisionButton('history-reopen', ${t('重新读取消息', 'Reload messages')}, () => readHistoryPage(page, [])));
        return;
      }
      if (!historyStatus(page)) {
        if (page.error) collabMain.append(revisionButton('history-refresh', ${t('返回并刷新目录', 'Back and refresh list')}, () => {
          popPage();
          const list = state.stack.at(-1)?.page;
          if (list?.kind === 'history') return readHistoryPage(list, [], true);
        }));
        return;
      }
      const { messages, nextCursor, notice } = page.data;
      const { item, version } = page;
      const link = item.linked;
      const actions = element('div', 'btn-row');
      if (link) {
        collabMain.append(element('div', 'field-hint', [link.name, link.role, link.groupName].filter(Boolean).join(' · ')));
        actions.append(revisionButton('history-profile', ${t('查看档案', 'View profile')}, button => openSessionDetail(link.sessionId, button)));
        if (link.historyLinked && link.membershipId && link.groupId === state.activeGroupId) {
          actions.append(revisionButton('history-receive', ${t('查看待接收约定', 'Review pending agreements')},
            button => openMemberChecklist(link.groupId, { ...link, agent: historyAgents.get(item.agent) }, button), 'primary-button'));
        }
      }
      actions.append(historyJoinButton(item, version));
      collabMain.append(actions);
      const excerpts = link?.historyLinked && link.membershipId && link.groupId === state.activeGroupId;
      if (link?.historyLinked && link.membershipId && !excerpts) {
        collabMain.append(element('p', 'empty-copy', ${t('请切换到会话所在组，然后重新打开历史会话分享摘录。', 'Switch to this session’s group and reopen history to share an excerpt.')}));
      }
      if (excerpts && messages.length) collabMain.append(element('p', 'empty-copy',
        ${t('在一条消息中选中文字后可整理为私有草稿。请先删除敏感信息。', 'Select text in one message to start a private draft. Remove sensitive details before sharing.')}));
      if (!messages.length && !notice) collabMain.append(element('div', 'banner', historyNotices.metadata));
      const transcript = element('div', 'section history-transcript');
      for (const [index, message] of messages.entries()) {
        const sender = message.role === 'user' ? ${t('用户', 'User')} : ${t('助手', 'Assistant')};
        const turn = element('section', 'history-turn');
        const head = element('div', 'history-row-head');
        head.append(element('span', message.role === 'user' ? 'row-title' : 'row-title history-assistant', sender));
        const text = element('textarea', 'textarea-input history-message');
        text.id = 'history-message-' + index;
        text.readOnly = true;
        text.setAttribute('aria-label', sender + ' · ' + (index + 1));
        text.textContent = message.text;
        text.value = message.text;
        if (excerpts) head.append(revisionButton('history-excerpt-' + index, ${t('摘录为私有草稿', 'Draft selected text')},
          button => startHistoryDraft(page, text, button), 'link-button'));
        turn.append(head, text);
        transcript.append(turn);
      }
      if (messages.length) collabMain.append(transcript);
      const nav = element('div', 'btn-row');
      if (page.cursors.length) nav.append(revisionButton('history-first', ${t('返回开头', 'Start over')}, () => readHistoryPage(page, [])));
      if (nextCursor) nav.append(revisionButton('btn-next-history-messages', ${t('下一页', 'Next page')},
        () => readHistoryPage(page, [nextCursor])));
      if (page.cursors.length || nextCursor) collabMain.append(nav);
    }

    function startHistoryDraft(page, text, button) {
      if (!historyCurrent(page) || page.version !== state.stateRevision) return;
      const body = text.value.slice(text.selectionStart, text.selectionEnd).trim();
      if (!body || body.length > 800) {
        setNotice('warn', ${t('请先选取消息片段', 'Select an excerpt first')}, ${t('在一条消息中选取 1 至 800 个字符。', 'Select 1 to 800 characters in one message.')});
        text.focus();
        return;
      }
      const { sessionId, membershipId, groupId, name } = page.item.linked;
      state.notice = null;
      pushPage({
        kind: 'publish', groupId, history: { ref: page.item.ref, sessionId, membershipId, name },
        draft: { ...publishDraft(), sourceMemberId: membershipId, subject: '', body }
      }, button);
      state.draftDirty = true;
    }

    function historyDraftFailure(page, error) {
      page.comparison = undefined;
      if (error?.code === 'INVALID_STATE') page.expired = true;
      if (error?.code === 'NOT_AUTHORIZED' || error?.code === 'NOT_FOUND') {
        state.draftDirty = false;
        state.stack = [];
        clearRevisions();
        setNotice('warn', ${t('会话权限已变化', 'Session access changed')}, ${t('请重新核实会话关联和组成员身份。', 'Check the session link and group membership again.')});
        renderWorkspace();
        return refreshCollaboration();
      }
      setNotice('warn', ${t('草稿已保留', 'Draft kept')}, error?.message || ${t('约定有变化，请重新比较。', 'An agreement changed. Compare again.')});
      renderWorkspace(true);
    }

    async function compareHistoryDraft(page, proposed, submit) {
      const { ref, sessionId, membershipId } = page.history;
      const { groupId, subject } = proposed;
      const draft = JSON.stringify(page.draft);
      const res = await sendCollab('collab.getHistoryBase', { ref, sessionId, membershipId, groupId, subject });
      if (!historyCurrent(page) || !submit.isConnected) return;
      submit.disabled = false;
      if (draft !== JSON.stringify(page.draft)) {
        return setNotice('warn', ${t('草稿已更改', 'Draft changed')}, ${t('请再次比较。', 'Compare the latest text again.')});
      }
      const head = res.data?.head;
      if (!res.ok || !Number.isSafeInteger(res.stateRevision) || res.stateRevision < state.stateRevision ||
          (head && (head.subject !== subject || (head.groupId && head.groupId !== groupId)))) {
        return historyDraftFailure(page, res.error);
      }
      page.comparison = { head, proposed, version: res.stateRevision, requestId: nextRequestId('excerpt') };
      renderWorkspace(true);
    }

    function renderHistoryReview(page, focusHeading) {
      const { head, proposed } = page.comparison;
      collabMain.append(pageHeader(${t('核对共享内容', 'Review shared content')}, focusHeading));
      const identity = element('div', 'banner');
      identity.append(element('div', 'banner-title', page.history.name + ' → ' + state.activeGroup.group.name),
        element('div', undefined, proposed.subject),
        element('div', undefined, ${t('发布后组内可见，订阅成员按版本核实。其他历史消息保持私有。', 'Publishing shares this text with the group. Subscribers confirm each version. Other messages stay private.')}));
      collabMain.append(identity);
      const grid = element('div', 'history-comparison');
      function column(label, data) {
        const card = section(label, topicLabel(data.topic));
        const body = element('div', 'card-body');
        body.append(element('div', 'row-title', data.title), element('pre', 'pre-box', data.body),
          element('span', 'field-hint', data.risk === 'critical' ? ${t('关键变更', 'Critical change')} : ${t('普通更新', 'Regular update')}),
          element('span', 'field-hint', ${t('前置 · ', 'Requires · ')} + (prerequisiteLabel(data) || ${t('无', 'None')})));
        card.append(body);
        grid.append(card);
      }
      if (head) column(${t('现行 v', 'Current v')} + head.seq, head);
      column(${t('私有草稿', 'Private draft')}, proposed);
      collabMain.append(grid);
      const actions = element('div', 'btn-row');
      const sameLinks = head && !head.unavailableLinks && (head.requiresSeqs?.length || 0) === (proposed.requiresSeqs?.length || 0)
        && (head.requiresSeqs || []).every(seq => proposed.requiresSeqs?.includes(seq));
      const same = sameLinks && ['title', 'body', 'risk', 'topic'].every(key => head[key] === proposed[key]);
      const discard = () => { state.draftDirty = false; popPage(); };
      if (same) {
        collabMain.append(element('div', 'banner', ${t('内容与当前版本一致，无需重复发布。', 'Already up to date. No new version is needed.')}));
        actions.append(revisionButton('history-skip', ${t('跳过', 'Skip')}, discard, 'primary-button'));
      } else {
        const label = head ? ${t('确认替代 v', 'Confirm replacement of v')} + head.seq : ${t('确认发布新约定', 'Publish new agreement')};
        const publish = revisionButton('history-publish', label, () => publishHistoryDraft(page), 'primary-button');
        publish.disabled = !!page.saving;
        if (head && !sameLinks) {
          const review = element('label', 'check-item');
          const check = element('input');
          check.type = 'checkbox';
          publish.disabled = true;
          check.disabled = !!page.saving;
          check.addEventListener('change', () => { publish.disabled = !check.checked; });
          review.append(check, element('span', undefined, ${t('前置已变化。我已核对草稿，发布时只保留上方列出的前置。', 'Prerequisites changed. I reviewed the draft and will keep only the prerequisites listed for it.')}));
          collabMain.append(review);
        }
        actions.append(publish);
      }
      if (!page.saving) {
        actions.append(revisionButton('history-edit', ${t('返回编辑', 'Edit draft')}, () => {
          page.comparison = undefined;
          renderWorkspace(true);
        }));
        if (!same) actions.append(revisionButton('history-discard', ${t('放弃草稿', 'Discard draft')}, discard, 'link-button'));
      }
      collabMain.append(actions);
    }

    async function publishHistoryDraft(page) {
      if (page.saving || !historyCurrent(page)) return;
      const { head, proposed, version, requestId } = page.comparison;
      if (version < state.stateRevision || state.activeGroupId !== proposed.groupId) return historyDraftFailure(page);
      page.saving = true;
      renderWorkspace();
      const result = await sendCollab('collab.publish', {
        ...proposed, historyRef: page.history.ref,
        ...(head ? { baseSeq: head.seq, requiresSeqs: proposed.requiresSeqs || [] } : {})
      }, { requestId, expectedStateRevision: version });
      if (!historyCurrent(page)) return;
      page.saving = false;
      if (!result.ok) return historyDraftFailure(page, result.error);
      state.draftDirty = false;
      state.stack = [];
      clearCollabMain();
      clearRevisions();
      setNotice('ok', ${t('已发布 v', 'Published v')} + result.data.seq, proposed.title);
      await refreshCollaboration({ groupId: proposed.groupId });
    }

    function historyJoinButton(item, version) {
      const linked = item.linked;
      const move = linked?.historyLinked && linked.groupId;
      const label = move ? ${t('换组', 'Change group')} : ${t('加入协作组', 'Add to group')};
      return revisionButton('history-add', label, button => {
        const groupId = state.activeGroupId === move ? '' : state.activeGroupId || '';
        pushPage({ kind: 'historyJoin', item, version, draft: {
          name: linked?.name ?? item.title.slice(0, 36), role: linked?.role || '',
          mode: linked?.mode || 'confirm', topics: linked?.topics || ['model', 'api'], groupId, newGroupName: ''
        } }, button);
      }, move ? 'secondary-button' : 'primary-button');
    }

    function renderHistoryJoin(page, focusHeading) {
      const { item, version, draft } = page;
      const linked = item.linked;
      const same = linked?.membershipId && linked.groupId === draft.groupId;
      const moving = linked?.membershipId && !same;
      const expired = page.expired || version !== state.stateRevision;
      collabMain.append(pageHeader(${t('加入协作组', 'Add to group')}, focusHeading), historyIdentity(item, true),
        element('p', 'empty-copy', ${t('原聊天保持私有。关联不会配对工具、授权读取或标记接收。', 'The chat stays private. Linking does not pair tools, grant access or mark updates as received.')}));
      if (otherHistoryProject(item)) {
        collabMain.append(element('div', 'banner warn', ${t('目标项目 ', 'Target project ')} + state.context.projectLabel +
          ${t('。跨项目入组前，VS Code 会请你单独确认。', '. VS Code will ask you to confirm this cross-project link separately.')}));
      }

      const card = element('section', 'card');
      const form = element('form', 'card-body');
      form.id = 'history-join-form';
      const controls = [];
      const confirmMove = element('input');
      const dirty = () => {
        state.draftDirty = true;
        if (moving) {
          confirmMove.checked = false;
          submit.disabled = true;
        }
      };
      const submit = element('button', 'primary-button full', moving ? ${t('确认换组', 'Confirm move')}
        : linked ? ${t('确认复用并关联', 'Reuse and link profile')} : ${t('确认创建档案并入组', 'Create profile and join')});
      submit.id = 'history-join';
      submit.type = 'submit';

      const target = element('label', 'field');
      const groups = element('select', 'select-input');
      groups.id = 'history-group';
      fillGroupOptions(groups, draft.groupId, linked?.historyLinked ? linked.groupId : undefined);
      const create = element('option', undefined, ${t('新建协作组', 'Create group')});
      create.value = '';
      groups.append(create);
      groups.value = draft.groupId;
      groups.addEventListener('change', () => {
        draft.groupId = groups.value;
        dirty();
        renderWorkspace();
        document.getElementById(draft.groupId ? 'history-group' : 'history-new-group')?.focus();
      });
      controls.push(groups);
      target.append(element('span', 'field-label', ${t('目标协作组', 'Target group')}), groups);
      form.append(target);

      function input(id, key, label, maxLength) {
        const field = element('label', 'field');
        const text = element('input', 'text-input');
        text.id = id;
        text.required = true;
        text.maxLength = maxLength;
        text.value = draft[key];
        text.addEventListener('input', () => { draft[key] = text.value; dirty(); });
        field.append(element('span', 'field-label', label), text);
        form.append(field);
        controls.push(text);
      }
      if (!draft.groupId) input('history-new-group', 'newGroupName', ${t('组名', 'Group name')}, 32);
      if (linked) {
        const current = element('div', 'banner');
        current.append(element('div', 'banner-title', ${t('复用档案 · ', 'Reuse profile · ')} + linked.name + ' #' + shortId(linked.sessionId)),
          element('div', undefined, [linked.role, modeLabel(linked.mode, false), linked.groupName].filter(Boolean).join(' · ')));
        form.append(current);
      } else {
        input('history-name', 'name', ${t('会话显示名', 'Session name')}, 36);
        input('history-role', 'role', ${t('私有职责', 'Private role')}, 28);
        const mode = sessionModeField(historyAgents.get(item.agent), draft.mode, () => {
          draft.mode = mode.select.value;
          dirty();
        });
        controls.push(mode.select);
        form.append(mode.field);
      }

      const topics = element('div', 'check-grid');
      for (const topic of TOPICS) {
        const label = element('label', 'check-item');
        const box = element('input');
        box.type = 'checkbox';
        box.value = topic.id;
        box.checked = (same ? linked.topics : draft.topics)?.includes(topic.id);
        box.disabled = !!same;
        box.addEventListener('change', () => {
          draft.topics = box.checked ? [...draft.topics, topic.id] : draft.topics.filter(id => id !== topic.id);
          dirty();
        });
        label.append(box, element('span', undefined, topic.label));
        topics.append(label);
        controls.push(box);
      }
      form.append(element('div', 'field-label', ${t('关注主题', 'Topics to follow')}), topics);
      if (same) form.append(element('p', 'empty-copy', ${t('同组复用会保留当前订阅与回执。', 'The current subscriptions and receipts will be kept.')}));
      if (moving) {
        const prompt = element('label', 'check-item');
        confirmMove.id = 'history-confirm-move';
        confirmMove.type = 'checkbox';
        confirmMove.addEventListener('change', () => { submit.disabled = !confirmMove.checked || expired; });
        controls.push(confirmMove);
        prompt.append(confirmMove, element('span', undefined, ${t('我确认退出原组并撤销旧许可。新成员需要重新核实接收。', 'Leave the old group and revoke its grants. The new membership needs fresh receipts.')}));
        form.append(prompt);
      }
      if (expired) form.append(element('div', 'banner warn', ${t('来源或协作数据已变化，请返回目录刷新后重新核对。', 'The source or group changed. Return to the list, refresh and review again.')}));
      submit.disabled = !!moving || expired || !!page.saving;
      if (page.saving || expired) for (const field of controls) field.disabled = true;
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!historyCurrent(page) || !form.isConnected || submit.disabled || page.saving ||
            state.stateRevision !== version || (moving && !confirmMove.checked)) return;
        page.saving = true;
        setNotice(null);
        submit.disabled = true;
        for (const field of controls) field.disabled = true;
        page.requestId ??= nextRequestId('history');
        const { name, role, mode, groupId, newGroupName } = draft;
        const res = await sendCollab('collab.joinHistory', {
          ref: item.ref, ...(groupId ? { groupId } : { newGroupName }),
          ...(linked ? { reuseSessionId: linked.sessionId } : { name, role, mode }),
          ...(moving ? { switchFrom: linked.membershipId } : {}),
          topics: same ? linked.topics || [] : draft.topics
        }, { expectedStateRevision: version, requestId: page.requestId });
        if (!historyCurrent(page)) return;
        page.saving = false;
        if (!res.ok) {
          if (res.error?.code === 'CANCELLED') {
            page.requestId = undefined;
            setNotice('warn', ${t('已取消入组', 'Joining cancelled')},
              ${t('已保留填写的内容，可重新确认。', 'Your entries are still here. You can try again.')});
            renderWorkspace();
            document.getElementById(moving ? 'history-confirm-move' : 'history-join')?.focus();
            return;
          }
          page.expired = ['CONFLICT', 'INVALID_STATE', 'NOT_AUTHORIZED'].includes(res.error?.code);
          if (res.error?.outcome !== 'unknown') page.requestId = undefined;
          setNotice('warn', ${t('未能确认关联', 'Link could not be confirmed')}, res.error?.message || '');
          return renderWorkspace();
        }
        state.draftDirty = false;
        state.pendingSwitch = null;
        state.stack = [];
        clearCollabMain();
        const viewId = currentViewId;
        await refreshCollaboration({ groupId: res.data.groupId });
        if (viewId !== currentViewId || state.stack.length || state.tab !== 'sessions') return;
        if (state.activeGroupId !== res.data.groupId || state.stateRevision !== res.stateRevision) {
          return setNotice('ok', ${t('已关联档案', 'Profile linked')}, ${t('请在会话详情核对最新接收记录。', 'Open the session profile to review current receipts.')});
        }
        pushPage({ kind: 'historyJoined', member: { ...res.data, name, agent: historyAgents.get(item.agent) } });
      });
      form.append(submit);
      card.append(form);
      collabMain.append(card);
    }

    function renderHistoryJoined(page, focusHeading) {
      collabMain.append(pageHeader(${t('已关联会话', 'Session linked')}, focusHeading));
      const body = element('div', 'card-body');
      body.append(element('div', 'row-title', page.member.name + ' · ' + state.activeGroup.group.name),
        element('div', 'field-hint', ${t('现在可以按订阅核对入组前仍有效的约定。原聊天没有共享。', 'Review active agreements for these subscriptions, including older updates. The original chat remains private.')}),
        revisionButton('history-receive', ${t('查看待接收约定', 'Review pending agreements')},
          button => openMemberChecklist(page.member.groupId, page.member, button), 'primary-button'),
        revisionButton('history-later', ${t('稍后处理', 'Review later')}, popPage, 'link-button'));
      collabMain.append(body);
    }

    function renderHistoryLink(page) {
      const card = section(${t('已关联历史会话', 'Linked session history')}, '');
      const body = element('div', 'card-body');
      const confirm = element('div', 'banner warn');
      const unlink = revisionButton('history-unlink', ${t('清除关联', 'Remove link')}, () => {
        confirm.hidden = false;
        unlink.hidden = true;
        action.focus();
      });
      const action = revisionButton('history-unlink-confirm', ${t('确认清除关联', 'Confirm removal')}, async button => {
        if (hasDraft()) return setNotice('warn', ${t('请先保存草稿', 'Save the draft first')}, '');
        button.disabled = true;
        const res = await sendCollab('collab.unlinkHistory', { sessionId: page.detail.session.id }, { expectedStateRevision: page.revision });
        if (!historyCurrent(page)) return;
        button.disabled = false;
        if (!res.ok) return setNotice('warn', ${t('清除关联失败', 'Could not remove link')}, res.error?.message || '');
        page.historyLinked = false;
        card.remove();
        if (hasDraft()) return setNotice('ok', ${t('关联已清除', 'Link removed')}, ${t('草稿保留在当前页面。', 'The current draft remains available here.')});
        state.stack = [];
        clearCollabMain();
        setNotice('ok', ${t('关联已清除', 'Link removed')}, ${t('原聊天与已发布约定保持不变。', 'The original chat and published agreements are unchanged.')});
        await refreshCollaboration();
      }, 'secondary-button danger');
      confirm.hidden = true;
      confirm.append(element('div', undefined, ${t('只清除历史来源关联。原聊天、工具配对和已发布约定保持不变。', 'Remove only the history link. The original chat, tool pairing and published agreements stay unchanged.')}),
        action, revisionButton('history-unlink-cancel', ${t('取消', 'Cancel')}, () => {
          confirm.hidden = true;
          unlink.hidden = false;
          unlink.focus();
        }, 'link-button'));
      body.append(unlink, confirm);
      card.append(body);
      return card;
    }
`);
