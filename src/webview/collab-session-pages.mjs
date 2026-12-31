import { localizedScript } from './localized-script.mjs';

export const collabSessionPagesScript = localizedScript(t => `
    function renderCreateGroupPage(focusHeading) {
      collabMain.append(pageHeader(${t('新建协作组', 'Create group')}, focusHeading));
      const card = element('section', 'card');
      const form = element('form', 'card-body');
      const field = element('label', 'field');
      field.append(element('span', 'field-label', ${t('协作组名称', 'Group name')}));
      const input = element('input', 'text-input');
      input.maxLength = 32;
      input.required = true;
      input.placeholder = ${t('例如：算法研发组', 'For example, API team')};
      input.addEventListener('input', () => { state.draftDirty = true; });
      field.append(input, element('span', 'field-hint', ${t('最多 32 个字符，组间共享记忆相互隔离。', 'Up to 32 characters. Each group has separate shared memory.')}));

      const submit = element('button', 'primary-button full', ${t('创建协作组', 'Create group')});
      submit.type = 'submit';
      let requestId = nextRequestId('grp');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        submit.disabled = true;
        const res = await sendCollab('collab.createGroup', { name: input.value }, { requestId });
        submit.disabled = false;
        if (!res.ok) {
          if (res.error?.outcome !== 'unknown') requestId = nextRequestId('grp');
          setNotice('error', ${t('创建协作组失败', 'Could not create group')}, res.error?.message || '');
          return;
        }
        state.draftDirty = false;
        requestId = nextRequestId('grp');
        state.stack = [];
        await refreshCollaboration({ groupId: res.data.groupId });
        setNotice('ok', ${t('已创建协作组', 'Group created')}, input.value.trim());
      });

      form.append(field, submit);
      card.append(form);
      collabMain.append(card);
    }

    function renderManageGroupPage(page, focusHeading) {
      const group = page.group;
      collabMain.append(pageHeader(${t('管理协作组 · ', 'Manage group · ')} + group.name, focusHeading));
      const isCurrent = () => state.stack.at(-1)?.page === page && !page.stale && page.revision !== undefined &&
        group.id === state.activeGroup?.group.id && page.revision === state.overviewRevision;
      if (!isCurrent()) {
        page.confirmDelete = false;
        page.stale = true;
        const latest = state.activeGroup?.group;
        const latestRevision = state.overviewRevision;
        const canReview = latest?.id === group.id && latestRevision !== undefined && latestRevision !== page.revision;
        const warning = element('div', 'banner warn');
        warning.setAttribute('role', 'alert');
        warning.append(element('div', 'banner-title', ${t('协作数据已变化，请重新核对后再操作。', 'Collaboration data changed. Review it before continuing.')}));
        if (canReview) warning.append(element('div', undefined, ${t('当前组名「', 'Current group “')} + latest.name + ${t('」', '”')}));
        if (page.draftName !== undefined) warning.append(element('div', undefined, ${t('已保留改名草稿「', 'Saved draft “')} + page.draftName + ${t('」', '”')}));
        const review = element('button', 'secondary-button', canReview ? ${t('重新核对协作组', 'Review group')} : ${t('刷新协作组', 'Refresh group')});
        review.id = 'btn-review-group';
        review.type = 'button';
        review.addEventListener('click', () => {
          const entry = state.stack.at(-1);
          if (entry?.page !== page || latestRevision !== state.overviewRevision) return;
          if (!canReview) return refreshCollaboration();
          state.pendingSwitch = null;
          entry.page = manageGroupPage(page.draftName);
          renderWorkspace(true);
        });
        warning.append(review);
        collabMain.append(warning);
        return;
      }

      function showFailure(title, error) {
        if (error?.code === 'CONFLICT') {
          page.stale = true;
          state.pendingSwitch = null;
          renderWorkspace();
          return;
        }
        setNotice('error', title, error?.message || '');
      }

      function requestDelete(action) {
        if (!isCurrent()) return;
        return requestNavigation(() => {
          if (isCurrent()) return action();
        });
      }

      const renameCard = element('section', 'card');
      const renameForm = element('form', 'card-body');
      const nameField = element('label', 'field');
      nameField.append(element('span', 'field-label', ${t('重命名协作组', 'Rename group')}));
      const nameInput = element('input', 'text-input');
      nameInput.id = 'input-rename-group';
      nameInput.maxLength = 32;
      nameInput.required = true;
      nameInput.value = page.draftName !== undefined ? page.draftName : group.name;
      nameInput.addEventListener('input', () => {
        page.draftName = nameInput.value;
        state.draftDirty = true;
      });
      nameField.append(nameInput, element('span', 'field-hint', ${t('仅修改组名，不影响组内会话或历史修订。', 'Renaming keeps sessions and revisions intact.')}));

      const renameBtn = element('button', 'primary-button full', ${t('保存新组名', 'Save new name')});
      renameBtn.id = 'btn-submit-rename-group';
      renameBtn.type = 'submit';
      let renameReqId = nextRequestId('rng');

      renameForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (!isCurrent()) return;
        renameBtn.disabled = true;
        const res = await sendCollab('collab.renameGroup', {
          groupId: group.id,
          name: nameInput.value
        }, { requestId: renameReqId, expectedStateRevision: page.revision });
        if (!isCurrent()) return;
        renameBtn.disabled = false;
        if (!res.ok) {
          if (res.error?.outcome !== 'unknown') renameReqId = nextRequestId('rng');
          showFailure(${t('重命名失败', 'Rename failed')}, res.error);
          return;
        }
        renameReqId = nextRequestId('rng');
        state.draftDirty = false;
        state.stack = [];
        setNotice('ok', ${t('已更新协作组名称', 'Group renamed')}, nameInput.value.trim());
        await refreshCollaboration({ groupId: group.id });
      });

      renameForm.append(nameField, renameBtn);
      renameCard.append(renameForm);
      collabMain.append(renameCard);

      const dangerSec = section(${t('危险操作', 'Danger zone')}, ${t('不可恢复', 'Permanent')});
      const dangerBody = element('div', 'card-body');
      if (!page.confirmDelete) {
        dangerBody.append(element('div', 'field-hint', ${t('删除协作组会移除该组的共享记忆与接收记录；组内会话会自动转为独立会话并保留私有职责与笔记。', 'Deleting a group removes shared memory and receipt records. Its sessions become independent and keep their private roles and notes.')}));
        const delBtn = element('button', 'secondary-button danger', ${t('删除当前协作组', 'Delete current group')});
        delBtn.id = 'btn-delete-group';
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => requestDelete(() => {
          page.confirmDelete = true;
          renderWorkspace();
        }));
        dangerBody.append(delBtn);
      } else {
        const warn = element('div', 'banner warn');
        warn.append(
          element('div', 'banner-title', ${t('确认删除协作组「', 'Delete group “')} + group.name + ${t('」？', '”?')}),
          element('div', undefined, ${t('该组所有共享修订、订阅和回执将被永久清除；组内会话档案仍会保留在「独立会话」中。', 'This permanently removes shared revisions, subscriptions and receipts. The sessions remain under Independent sessions.')})
        );
        const row = element('div', 'btn-row');
        const confirmBtn = element('button', 'secondary-button danger', ${t('确认删除协作组', 'Confirm deletion')});
        confirmBtn.id = 'btn-confirm-delete-group';
        confirmBtn.type = 'button';
        let delReqId = nextRequestId('delg');
        confirmBtn.addEventListener('click', () => requestDelete(async () => {
          if (!page.confirmDelete) return;
          confirmBtn.disabled = true;
          const res = await sendCollab('collab.deleteGroup', {
            groupId: group.id
          }, { requestId: delReqId, expectedStateRevision: page.revision });
          if (!isCurrent()) return;
          confirmBtn.disabled = false;
          if (!res.ok) {
            if (res.error?.outcome !== 'unknown') delReqId = nextRequestId('delg');
            showFailure(${t('删除协作组失败', 'Could not delete group')}, res.error);
            return;
          }
          delReqId = nextRequestId('delg');
          state.draftDirty = false;
          state.stack = [];
          state.activeGroupId = undefined;
          clearRevisions();
          setNotice('ok', ${t('已删除协作组', 'Group deleted')}, group.name + ${t('（原成员已保留为独立会话）', ' (members kept as independent sessions)')});
          await refreshCollaboration();
        }));
        const cancelBtn = element('button', 'secondary-button', ${t('取消', 'Cancel')});
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => { page.confirmDelete = false; renderWorkspace(); });
        row.append(confirmBtn, cancelBtn);
        warn.append(row);
        dangerBody.append(warn);
      }
      dangerSec.append(dangerBody);
      collabMain.append(dangerSec);
    }

    function sessionModeField(agent, mode, onChange = () => { state.draftDirty = true; }) {
      const field = element('label', 'field');
      const select = element('select', 'select-input');
      select.id = 'select-session-mode';
      const confirm = element('option', undefined, mode ? ${t('每次确认', 'Confirm each time')} : ${t('每次确认（推荐）', 'Confirm each time (recommended)')});
      confirm.value = 'confirm';
      const auto = element('option');
      auto.value = 'auto';
      const paused = element('option', undefined, ${t('暂停接收', 'Paused')});
      paused.value = 'paused';
      // Keep the saved mode and its inbox classification when only manual delivery is available.
      function updateAgent(value) {
        auto.textContent = isAntigravity(value) ? ${t('普通项手工领取，关键项确认', 'Manual for regular items, confirm critical items')}
          : mode ? ${t('下轮自动（手工通道仍需操作）', 'Next turn (manual channels need action)')} : ${t('下轮自动（无自动通道时仍手工）', 'Next turn (manual without a connection)')};
      }
      updateAgent(agent);
      select.append(confirm, auto, paused);
      select.value = mode ?? 'confirm';
      select.addEventListener('change', onChange);
      field.append(element('span', 'field-label', ${t('接收模式', 'Receipt mode')}), select);
      return { field, select, updateAgent };
    }

    function renderCreateSessionPage(page, focusHeading) {
      collabMain.append(pageHeader(page.groupId ? ${t('添加会话到当前组', 'Add session to current group')} : ${t('添加独立会话', 'Add independent session')}, focusHeading));
      const info = element('div', 'banner');
      info.append(
        element('div', 'banner-title', ${t('手动创建档案 · 未绑定自动通道', 'Manual profile · No automatic connection')}),
        element('div', undefined, ${t('创建档案不会授予读取权限。保存后可在会话详情查看该工具支持的交接方式。', 'Creating a profile grants no read access. After saving, open the session details to see available handoff methods.')})
      );
      collabMain.append(info);

      const card = element('section', 'card');
      const form = element('form', 'card-body');

      const agentField = element('label', 'field');
      agentField.append(element('span', 'field-label', ${t('Agent 工具', 'Agent tool')}));
      const agentSel = element('select', 'select-input');
      agentSel.id = 'select-session-agent';
      for (const agent of AGENTS) {
        const opt = element('option', undefined, agent === '其他' ? ${t('其他', 'Other')} : agent);
        opt.value = agent;
        agentSel.append(opt);
      }
      const mode = sessionModeField(AGENTS[0]);
      agentSel.addEventListener('change', () => {
        mode.updateAgent(agentSel.value);
        state.draftDirty = true;
      });
      agentField.append(agentSel);

      const nameField = element('label', 'field');
      nameField.append(element('span', 'field-label', ${t('会话显示名', 'Session display name')}));
      const nameInput = element('input', 'text-input');
      nameInput.maxLength = 36;
      nameInput.required = true;
      nameInput.placeholder = ${t('例如：后处理与后端', 'For example, Backend')};
      nameInput.addEventListener('input', () => { state.draftDirty = true; });
      nameField.append(nameInput);

      const roleField = element('label', 'field');
      roleField.append(element('span', 'field-label', ${t('私有职责', 'Private role')}));
      const roleInput = element('input', 'text-input');
      roleInput.maxLength = 28;
      roleInput.required = true;
      roleInput.placeholder = ${t('例如：后端工程师', 'For example, Backend engineer')};
      roleInput.addEventListener('input', () => { state.draftDirty = true; });
      roleField.append(roleInput);

      form.append(agentField, nameField, roleField, mode.field);

      const topicChecks = [];
      if (page.groupId) {
        const topicsField = element('div', 'field');
        topicsField.append(element('span', 'field-label', ${t('关注主题', 'Topics to follow')}));
        const grid = element('div', 'check-grid');
        for (const topic of TOPICS) {
          const label = element('label', 'check-item');
          const box = element('input');
          box.type = 'checkbox';
          box.value = topic.id;
          box.checked = topic.id === 'model' || topic.id === 'api';
          box.addEventListener('change', () => { state.draftDirty = true; });
          topicChecks.push(box);
          label.append(box, element('span', undefined, topic.label));
          grid.append(label);
        }
        topicsField.append(grid);
        form.append(topicsField);
      }

      const submit = element('button', 'primary-button full', page.groupId ? ${t('创建并加入协作组', 'Create and join group')} : ${t('创建独立会话', 'Create independent session')});
      submit.type = 'submit';
      page.createReqId ??= nextRequestId('ses');
      page.joinReqId ??= nextRequestId('join');

      function updateForm(busy) {
        submit.disabled = busy;
        for (const field of [agentSel, nameInput, roleInput, mode.select]) field.disabled = busy || Boolean(page.created);
        for (const box of topicChecks) box.disabled = busy;
        if (page.created) submit.textContent = ${t('重试加入协作组', 'Retry joining group')};
      }
      if (page.created) {
        agentSel.value = page.created.agent;
        mode.updateAgent(agentSel.value);
        nameInput.value = page.created.name;
        roleInput.value = page.created.role;
        mode.select.value = page.created.mode;
        for (const box of topicChecks) box.checked = page.joinTopics.includes(box.value);
        updateForm(false);
      }

      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled || !form.isConnected || state.stack.at(-1)?.page !== page) return;
        updateForm(true);
        state.draftDirty = true;
        // Once acknowledged, creation is final even if joining repeatedly hits a write lock.
        if (!page.created) {
          const profile = { agent: agentSel.value, name: nameInput.value, role: roleInput.value, mode: mode.select.value };
          const created = await sendCollab('collab.createSession', profile, { requestId: page.createReqId });
          if (state.stack.at(-1)?.page !== page) return;
          if (!created.ok) {
            updateForm(false);
            if (created.error?.outcome !== 'unknown' && created.error?.code !== 'STORAGE_BUSY') {
              page.createReqId = nextRequestId('ses');
            }
            setNotice('error', ${t('创建会话失败', 'Could not create session')}, created.error?.message || '');
            return;
          }
          page.created = { ...profile, sessionId: created.data.sessionId };
        }
        if (page.groupId) {
          page.joinTopics = topicChecks.filter(box => box.checked).map(box => box.value);
          const joined = await sendCollab('collab.join', {
            sessionId: page.created.sessionId,
            groupId: page.groupId,
            topics: page.joinTopics
          }, { requestId: page.joinReqId });
          if (state.stack.at(-1)?.page !== page) return;
          if (!joined.ok) {
            updateForm(false);
            if (joined.error?.outcome !== 'unknown' && joined.error?.code !== 'STORAGE_BUSY') page.joinReqId = nextRequestId('join');
            setNotice('warn', ${t('会话已创建但入组失败', 'Session created but could not join group')}, joined.error?.message || '');
            await refreshCollaboration({ preserveEditing: true });
            return;
          }
        }
        state.draftDirty = false;
        state.stack = [];
        setNotice('ok', ${t('已创建会话档案', 'Session profile created')}, page.created.name.trim());
        await refreshCollaboration();
      });

      form.append(submit);
      card.append(form);
      collabMain.append(card);
    }

    const BINDABLE_AGENTS = new Set(['Codex', 'Claude Code']);
    const PULL_LABELS = new Map([
      ['bound', ${t('已绑定', 'Paired')}], ['connected', ${t('已连接', 'Connected')}], ['interrupted', ${t('连接中断', 'Disconnected')}], ['unknown', ${t('状态未知', 'Unknown')}]
    ]);

    // Channel events can overtake a detail read without changing the profile revision.
    function mergePullStatus(target, { pullStatus, pullVersion, proposalExpiresAtMs, autoDetect }) {
      if (!PULL_LABELS.has(pullStatus) || !Number.isSafeInteger(pullVersion) ||
          pullVersion < 0 || pullVersion <= (target.pullVersion ?? -1)) return false;
      target.pullStatus = pullStatus;
      target.pullVersion = pullVersion;
      target.proposalExpiresAtMs = pullStatus === 'connected' && Number.isSafeInteger(proposalExpiresAtMs)
        ? proposalExpiresAtMs : undefined;
      target.autoDetect = target.proposalExpiresAtMs ? (autoDetect === 'local' ? 'local' : autoDetect === true) : false;
      return true;
    }

    function paintPullStatus(node, status) {
      node.className = 'tag' + (status === 'connected' ? ' ok' : status === 'interrupted' ? ' critical' : '');
      node.textContent = ${t('本窗口拉取 · ', 'Pulls in this window · ')} + PULL_LABELS.get(status);
    }

    function applyPullStatus(message) {
      const { sessionId } = message;
      if (typeof sessionId !== 'string' || !sessionId) return;
      const opening = state.openingSession;
      if (opening?.sessionId === sessionId) mergePullStatus(opening, message);
      const page = state.stack.findLast(entry => entry.page.kind === 'sessionDetail' &&
        entry.page.detail.session.id === sessionId)?.page;
      if (!page?.bindingSuffix && !page?.bindingChange) return;
      if (page.bindingChange?.revoked || !mergePullStatus(page, message)) return;
      const current = state.stack.at(-1)?.page;
      if (current?.kind === 'privateProposals' && current.sessionId === sessionId && page.pullStatus === 'unknown') {
        return renderWorkspace();
      }
      const change = message.proposalSaved;
      const reviewing = current?.kind === 'privateProposals' && current.sessionId === sessionId;
      if (page.proposalExpiresAtMs > Date.now() && (current === page || reviewing)) {
        if (change === 'withdrawn' || change === 'corrected') {
          if (reviewing) renderWorkspace();
          setNotice('ok', change === 'withdrawn' ? ${t('已撤回私有候选', 'Private proposal withdrawn')}
            : ${t('已更正私有候选', 'Private proposal corrected')},
            ${t('共享约定未改变。', 'The shared agreement is unchanged.')}, sessionId);
        } else if (change === true) {
          setNotice('ok', ${t('有私有候选待核对', 'Private proposal ready for review')}, current === page
            ? ${t('点击「查看私有候选」比对原约定。', 'Select View private proposals to compare the original agreement.')}
            : ${t('点击「刷新候选」查看最新内容。', 'Select Refresh proposals for the latest changes.')}, sessionId);
        }
      }
      if (page.bindingChange || current !== page) return;
      const badge = document.getElementById('session-pull-status');
      if (badge) paintPullStatus(badge, page.pullStatus);
      page.updateBinding?.();
    }

    async function openSessionDetail(sessionId, triggerEl, membershipId) {
      const origin = state.stack.at(-1);
      const pending = origin?.page.kind === 'pending' && origin.page;
      // Only the latest click can open a page. Keep at most its newest event until then.
      const opening = state.openingSession = { sessionId };
      if (pending) pending.opening = opening;
      const res = await sendCollab('collab.getSession', { sessionId });
      if (state.openingSession !== opening) return;
      state.openingSession = undefined;
      if (state.stack.at(-1) !== origin || (triggerEl && !triggerEl.isConnected)) return;
      const page = sessionDetailPage(res, sessionId, opening);
      if (pending) {
        if (pending.opening !== opening || pending.groupId !== state.activeGroupId) return;
        if (!page || page.revision !== pending.version || page.revision !== state.stateRevision ||
            !matchesInbox(res.data, sessionId, pending.groupId, membershipId)) {
          return invalidatePending(pending, res.ok && res.stateRevision !== pending.version);
        }
      }
      if (!page) {
        setNotice('error', ${t('读取会话详情失败', 'Could not load session details')}, res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      pushPage(page, triggerEl);
    }

    function sessionDetailPage(res, sessionId, previous) {
      if (!res.ok || res.data?.detail?.session?.id !== sessionId || !Number.isSafeInteger(res.stateRevision) ||
          res.stateRevision < Math.max(previous.revision ?? 0, previous.inboxRevision ?? 0, previous.bindingChange?.revision ?? 0)) return;
      const { detail, inbox, contextState, claudeAvailable, pullAvailable, compactAvailable } = res.data;
      const bindingSuffix = BINDABLE_AGENTS.has(detail.session.agent) ? res.data.bindingSuffix : undefined;
      const page = {
        kind: 'sessionDetail',
        revision: res.stateRevision,
        inboxRevision: res.stateRevision,
        detail, inbox, contextState, bindingSuffix, claudeAvailable, pullAvailable, compactAvailable,
        historyLinked: res.data.historyLinked,
        bindingChange: undefined,
        pullStatus: bindingSuffix ? 'unknown' : undefined,
        proposalExpiresAtMs: undefined,
        autoDetect: false,
        pullVersion: undefined
      };
      if (bindingSuffix) {
        // Read-only checks can discover another window's ownership at the same version.
        // Start with the fresh detail, then keep only strictly newer events.
        mergePullStatus(page, res.data);
        if (mergePullStatus(page, previous) && previous.bindingSuffix && previous.bindingSuffix !== bindingSuffix) {
          // Retain the version floor, never the previous binding's channel.
          page.pullStatus = 'unknown';
          page.proposalExpiresAtMs = undefined;
          page.autoDetect = false;
        }
      }
      return page;
    }

    async function reloadSessionDetail(page) {
      if (page.restoreReload !== 'pending' || state.stack.at(-1)?.page !== page) return;
      page.restoreReload = 'loading';
      const sessionId = page.detail.session.id;
      const res = await sendCollab('collab.getSession', { sessionId });
      const entry = state.stack.at(-1);
      if (entry?.page !== page) {
        page.restoreReload = 'pending';
        return;
      }
      const refreshed = sessionDetailPage(res, sessionId, page);
      const membership = page.detail.membership;
      if (!refreshed || res.stateRevision < state.stateRevision || (page.inbox?.pendingCounts &&
          !matchesInbox(res.data, sessionId, membership.groupId, membership.membershipId))) {
        page.restoreReload = 'failed';
        renderWorkspace();
        return;
      }
      // Replace the form and its version together. Old callbacks retain their original revision.
      entry.page = refreshed;
      state.stateRevision = res.stateRevision;
      renderWorkspace();
      document.getElementById(page.returnTo ?? 'btn-open-restore')?.focus();
    }

    function renderSessionDetailPage(page, focusHeading) {
      const { session, membership } = page.detail;
      collabMain.append(pageHeader(session.name + ' #' + shortId(session.id), focusHeading));
      if (page.restoreReload) {
        if (page.restoreReload !== 'failed') {
          collabMain.append(element('div', 'loading', ${t('正在读取最新会话详情…', 'Loading current session details…')}));
          void reloadSessionDetail(page);
        } else {
          const warning = element('div', 'banner warn', ${t('未能读取最新会话详情，请重试或返回会话列表。', 'Could not load the latest details. Retry or return to the session list.')});
          const retry = element('button', 'secondary-button', ${t('重新读取详情', 'Reload details')});
          retry.id = 'btn-retry-session-detail';
          retry.type = 'button';
          retry.addEventListener('click', () => {
            if (state.stack.at(-1)?.page !== page) return;
            page.restoreReload = 'pending';
            renderWorkspace();
          });
          warning.append(retry);
          collabMain.append(warning);
        }
        return;
      }

      collabMain.append(renderSessionBinding(page));
      if (page.historyLinked) collabMain.append(renderHistoryLink(page));
      renderSessionProfile(page, session, membership);
    }

    async function compactCodex(page) {
      const { revision, bindingSuffix } = page;
      const sessionId = page.detail.session.id;
      // A blocker save can advance this same page while native compaction runs.
      const current = () => state.stack.at(-1)?.page === page && !page.restoreReload &&
        page.detail.session.id === sessionId && page.bindingSuffix === bindingSuffix;
      const busy = state.compacting;
      if (!current() || busy.has(sessionId) || page.pairing || page.pullAction) return;
      if (hasDraft()) return setNotice('warn', ${t('请先保存草稿', 'Save your draft first')}, ${t('保存后再压缩 Codex 会话。', 'Save before compacting the Codex session.')});
      busy.add(sessionId);
      page.updateBinding();
      const manual = ${t('可打开「手动恢复预览」核对内容。', 'Open the manual restore preview to check the content.')};
      try {
        const result = await sendCollab('collab.compactCodex', { sessionId }, { expectedStateRevision: revision });
        if (!result.ok || result.data !== null ||
            !Number.isSafeInteger(result.stateRevision) || result.stateRevision <= revision) {
          if (current()) setNotice('warn', ${t('请核对 Codex 压缩结果', 'Check the Codex compaction result')}, [result.error?.message, manual].filter(Boolean).join(' '));
          return;
        }
        const latest = current() && await sendCollab('collab.getSession', { sessionId });
        if (!current()) {
          // A child page may now own the editor. Refresh its parent only on return.
          if (state.stack.at(-1)?.page !== page && state.stack.some(entry => entry.page === page)) {
            page.restoreReload ??= 'pending';
          }
          return;
        }
        const refreshed = sessionDetailPage(latest, sessionId, page);
        if (!refreshed || refreshed.revision < Math.max(result.stateRevision, state.stateRevision)) {
          return setNotice('warn', ${t('请重新打开详情核对压缩结果', 'Reopen session details to check the result')}, ${t('请保留未保存的内容。', 'Keep your unsaved changes. ')} + manual);
        }
        if (hasDraft()) {
          const pending = refreshed.bindingSuffix === bindingSuffix && refreshed.contextState?.needsRestore === true;
          return setNotice('warn', pending ? ${t('当前会话待恢复', 'Session needs a restore')} : ${t('请核对压缩结果', 'Check compaction result')}, ${t('请保留草稿，重新打开详情核对最新代次。', 'Keep your draft and reopen the session to check the current generation.')});
        }
        state.stack.at(-1).page = refreshed;
        state.stateRevision = refreshed.revision;
        renderWorkspace();
        if (refreshed.bindingSuffix !== bindingSuffix) return setNotice('warn', ${t('会话绑定已变化', 'Session pairing changed')}, manual);
        if (refreshed.contextState?.needsRestore !== true) return setNotice('warn', ${t('请核对当前会话状态', 'Check the current session status')}, manual);
        setNotice('ok', ${t('当前会话待恢复', 'Session needs a restore')}, manual);
        document.getElementById('btn-open-restore')?.focus();
      } finally {
        busy.delete(sessionId);
        const active = state.stack.at(-1)?.page;
        if (state.compacting === busy && active?.kind === 'sessionDetail' && active.detail.session.id === sessionId) {
          active.updateBinding?.();
        }
      }
    }

    function currentSessionInbox(page) {
      const { membership } = page.detail;
      return page.inbox && membership.groupId === state.activeGroup?.group.id && membership.membershipId === page.inbox.membershipId;
    }

    function sessionPaused(page) {
      // Inbox counts can refresh while an unsaved profile keeps its previous mode.
      return page.detail.session.mode === 'paused' || page.inbox?.counts.paused > 0;
    }

    function manualHandoffHint(page) {
      if (!page.detail.membership) return state.groups.length
        ? ${t('未入组。请在「协作组归属」选择并加入协作组。', 'Independent session. Choose a group under Group membership and join it.')}
        : ${t('未入组。请先新建协作组。', 'Independent session. Create a group first.')};
      if (sessionPaused(page)) return page.detail.session.mode === 'paused'
        ? ${t('已暂停接收。将「接收模式」改为「每次确认」并保存。', 'Receipts paused. Set Receipt mode to Confirm each time and save.')}
        : ${t('已暂停接收。请保留草稿，重新打开会话核对。', 'Receipts paused. Keep your draft and reopen the session to check.')};
      if (!currentSessionInbox(page)) return ${t('请从所属协作组重新打开会话，核对接收记录。', 'Reopen the session from its group to review receipt records.')};
      if (page.inbox.counts.total <= page.inbox.counts.received) return ${t('暂无待收修订，可检查下方的订阅主题。', 'No pending revisions. Check the subscribed topics below.')};
      return ${t('在「接收记录」点「核实与交接」。复制预览并粘贴到目标会话，收到后再确认。', 'Choose Verify and hand off under Receipt history. Copy the preview into the target session, then confirm after verifying receipt.')};
    }

    function renderSessionBinding(page) {
      const { session, membership } = page.detail;
      const idBanner = element('div', 'banner');
      idBanner.id = 'session-binding';
      if (isAntigravity(session.agent)) {
        const tool = session.agent === 'Antigravity' ? ${t('Antigravity 桌面端', 'Antigravity desktop')} : session.agent;
        idBanner.append(
          element('div', 'banner-title', tool + ${t(' · 仅手工交接', ' · Manual handoff only')}),
          element('div', 'field-hint', ${t('目标会话身份尚未核验，不会自动发送共享内容。', 'The target session is unverified. Shared content will not be sent automatically.')}),
          element('div', undefined, manualHandoffHint(page))
        );
        return idBanner;
      }
      const codex = session.agent === 'Codex';
      const claude = session.agent === 'Claude Code';
      const canPair = codex || (claude && page.claudeAvailable === true);
      const canReceive = canPair && page.bindingSuffix && membership && session.mode !== 'paused';
      const canStart = canReceive && page.pullAvailable === true;
      if (page.bindingChange) {
        idBanner.append(element('div', 'banner-title', session.agent +
          (page.bindingChange.revoked ? ${t(' · 未绑定', ' · Unpaired')} : ${t(' · 本窗口拉取 · 状态未知', ' · Pulls in this window · Unknown')})),
          element('div', 'field-hint', ${t('如需核对绑定，请重新打开详情。', 'Reopen the details to check the pairing.')}));
        return idBanner;
      }
      const header = element('div', 'row-head');
      header.append(element('span', 'banner-title', session.agent + (page.bindingSuffix
        ? ${t(' · 绑定尾号 ', ' · Pairing suffix ')} + page.bindingSuffix : ${t(' · 未绑定', ' · Unpaired')})));
      if (page.bindingSuffix) {
        const badge = element('span');
        badge.id = 'session-pull-status';
        badge.setAttribute('role', 'status');
        paintPullStatus(badge, page.pullStatus);
        header.append(badge);
      }
      idBanner.append(header,
        element('div', undefined, membership
          ? ${t('所属协作组：', 'Group · ')} + membership.groupName + ${t(' · 接收模式：', ' · Receipt mode · ')} + modeLabel(session.mode, canStart)
          : ${t('独立会话（未加入协作组，不接收组内消息）', 'Independent session (no group updates)')})
      );
      if (page.bindingSuffix) {
        idBanner.append(element('div', 'field-hint', ${t('连接状态与回执无关。其他窗口有改动时，请重新打开详情核对。', 'Connection status does not indicate receipt. Reopen the details after changes in another window.')}));
      }
      if (codex) {
        idBanner.append(element('div', 'field-hint', ${t('查找时只核对本机 Codex 会话的首条元数据，也可手选文件。绑定不授予读取权限。', 'Discovery reads the first local Codex metadata record only. You can also select a file. Pairing grants no read access.')}));
      } else if (canPair) {
        idBanner.append(element('div', 'field-hint', ${t('请在 VS Code 文件选择器中选择当前项目的本机 Claude Code 根会话 JSONL 文件。绑定不授予读取权限。', 'Select the project’s local Claude Code root session JSONL file in VS Code. Pairing grants no read access.')}));
      } else {
        idBanner.append(element('div', 'field-hint', claude
          ? ${t('当前环境或 Claude Code 版本不支持新绑定和启动拉取，请使用手工交接。', 'This environment or Claude Code version does not support new pairings or pulls. Use a manual handoff.')}
          : ${t('该工具仅支持手工交接。', 'This tool supports manual handoffs only.')}));
      }
      if (canPair || page.bindingSuffix) {
        const controls = element('div', 'btn-row');
        const pairing = [];
        for (const revoke of [false, true]) {
          if (revoke ? !page.bindingSuffix : !canPair) continue;
          const button = element('button', 'link-button', revoke ? ${t('解除绑定', 'Unpair')} :
            (codex ? ${t('查找并', 'Find and ')} : ${t('选择文件并', 'Select file and ')}) + (page.bindingSuffix ? ${t('更换', 'replace pairing')} : ${t('绑定', 'pair')}));
          button.type = 'button';
          button.id = revoke ? 'btn-unpair-session' : 'btn-pair-session';
          pairing.push(button);
          button.addEventListener('click', async () => {
            if (!button.isConnected || button.disabled || page.pairing || page.bindingChange || state.stack.at(-1)?.page !== page) return;
            if (hasDraft()) return setNotice('warn', ${t('请先保存草稿', 'Save your draft first')}, ${t('保存后再更改会话绑定。', 'Save before changing the session pairing.')});
            const revision = page.revision;
            page.pairing = true;
            page.updateBinding();
            const result = await sendCollab(revoke ? 'collab.unpairSession' : 'collab.pairSession',
              { sessionId: session.id }, { expectedStateRevision: revision });
            page.pairing = false;
            page.updateBinding();
            if (!state.stack.some(entry => entry.page === page)) return;
            // Never keep the old channel while verifying a changed binding, even if the
            // replacement has the same suffix or a new draft prevents a full refresh.
            if (result.ok || result.error?.outcome === 'unknown') {
              page.bindingChange = { revision: result.stateRevision, revoked: result.ok && revoke };
              page.bindingSuffix = undefined;
              page.claudeAvailable = undefined;
              page.pullAvailable = undefined;
              page.compactAvailable = undefined;
              page.pullStatus = 'unknown';
              page.proposalExpiresAtMs = undefined;
              page.autoDetect = false;
              page.pullAction = undefined;
              if (state.stack.at(-1)?.page === page) {
                document.getElementById('session-binding')?.replaceWith(renderSessionBinding(page));
              }
            }
            if (state.stack.at(-1)?.page !== page) return;
            if (!result.ok) return setNotice('warn', ${t('请核对绑定状态', 'Check pairing status')}, result.error.message);
            const latest = await sendCollab('collab.getSession', { sessionId: session.id });
            if (state.stack.at(-1)?.page !== page) return;
            const refreshed = sessionDetailPage(latest, session.id, page);
            if (!refreshed || refreshed.revision < state.stateRevision || hasDraft() || page.revision !== revision) {
              return setNotice('warn', ${t('绑定已变更', 'Pairing updated')}, ${t('请保留草稿，重新打开详情核对。', 'Keep your draft and reopen session details to review.')});
            }
            Object.assign(page, refreshed);
            state.stateRevision = latest.stateRevision;
            renderWorkspace();
            setNotice('ok', page.bindingSuffix ? ${t('已记录会话绑定', 'Session paired')} : ${t('已解除绑定', 'Session unpaired')}, ${t('绑定本身不授予读取权限。', 'Pairing alone grants no read access.')});
          });
          controls.append(button);
        }
        if (canReceive && !canStart && page.pullStatus !== 'connected') {
          idBanner.append(element('div', 'field-hint', ${t('当前环境不支持启动 ', 'Cannot start ')} + session.agent + ${t(' 拉取，可使用手工交接。', ' pulls here. Use a manual handoff.')}));
        }
        // Pausing receipt or losing the launcher must not strand a live channel.
        const open = canStart && element('button', 'link-button', ${t('启动 ', 'Start ')} + session.agent + ${t(' 拉取', ' pull')});
        const canReview = (codex || claude) && page.bindingSuffix && membership?.topics?.length && !sessionPaused(page) &&
          membership.groupId === state.activeGroupId && membership.membershipId;
        const propose = canReview && canStart && element('button', 'link-button', codex
          ? ${t('启动并整理约定', 'Start with decision capture')} : ${t('启动并允许提案', 'Start with proposals')});
        const review = canReview && revisionButton('btn-view-proposals', ${t('查看私有候选', 'View private proposals')}, button => {
          if (state.stack.at(-1)?.page !== page || page.bindingChange || page.revision !== state.stateRevision || sessionPaused(page)) return;
          pushPage({ kind: 'privateProposals', version: page.revision, groupId: membership.groupId,
            membershipId: membership.membershipId, sessionId: session.id, agent: session.agent, name: session.name, groupName: membership.groupName }, button);
        }, 'link-button');
        const grant = (codex || claude) && page.bindingSuffix && element('div', 'field-hint');
        const stop = page.bindingSuffix && (claude || canStart || page.pullStatus === 'connected' || page.pullAction) &&
          element('button', 'link-button', ${t('停止拉取', 'Stop pull')});
        const compact = codex && page.compactAvailable === true && page.bindingSuffix && session.mode !== 'paused' &&
          element('button', 'link-button');
        // Update only the controls, including after a re-render while a native prompt is open.
        page.updateBinding = () => {
          const busy = state.compacting.has(session.id);
          const locked = Boolean(page.pairing || page.pullAction || busy);
          for (const button of pairing) button.disabled = locked;
          if (open) open.disabled = locked;
          const changed = page.revision !== state.stateRevision || sessionPaused(page);
          if (review) review.disabled = locked || changed;
          if (propose) propose.disabled = review.disabled;
          if (grant) {
            const until = !changed && page.pullStatus === 'connected' && page.proposalExpiresAtMs;
            grant.hidden = !until;
            grant.textContent = !until ? '' : until <= Date.now() ? ${t('本窗口授权已到期。', 'Proposal access expired in this window.')}
              : (codex && page.autoDetect === 'local'
                ? ${t('仅本地识别 · 不额外调用模型，截止时间 ', 'Local detection only · No extra model requests. Ends at ')}
                : codex && page.autoDetect
                  ? ${t('已开启提案和自动识别，截止时间 ', 'Proposals and detection end at ')}
                  : ${t('本窗口提案授权截止时间 ', 'Proposal access in this window ends at ')}) + formatTime(until, true);
          }
          if (stop) stop.disabled = page.pullAction?.start === false || (busy && page.pullStatus !== 'connected');
          if (compact) {
            compact.hidden = page.pullStatus !== 'bound' && page.pullStatus !== 'interrupted';
            compact.disabled = compact.hidden || locked;
            compact.textContent = busy ? ${t('等待 Codex 压缩结果…', 'Waiting for Codex compaction…')} : ${t('在 Codex 中压缩…', 'Compact in Codex…')};
          }
        };
        page.updateBinding();
        if (stop) {
          for (const button of [open, stop, propose].filter(Boolean)) {
            const start = button !== stop;
            const withProposals = button === propose;
            button.type = 'button';
            button.id = withProposals ? 'btn-open-proposal-pull' : start ? 'btn-open-pull' : 'btn-stop-pull';
            button.addEventListener('click', async () => {
              if (!button.isConnected || state.stack.at(-1)?.page !== page || page.bindingChange || button.disabled) return;
              if (withProposals && (hasDraft() || page.revision !== state.stateRevision || sessionPaused(page))) {
                return setNotice('warn', ${t('请核对会话设置', 'Check your session settings')},
                  ${t('请保留草稿，重新核对接收模式和主题后再允许提案。', 'Keep your draft and check the receipt mode and topics before enabling proposals.')}, session.id);
              }
              const action = page.pullAction = { start };
              page.updateBinding();
              if (start) setNotice('warn', ${t('等待 ', 'Waiting for ')} + session.agent + ${t(' 连接', ' connection')}, ${t('请检查终端提示。连接后仍需主动读取和确认。', 'Check the terminal prompt. Read and acknowledge items manually after connecting.')}, session.id);
              const res = await sendCollab(withProposals ? 'collab.openProposalPull' : start ? 'collab.openPull' : 'collab.stopPull',
                { sessionId: session.id, ...(withProposals && { membershipId: membership.membershipId }) },
                { expectedStateRevision: page.revision });
              if (page.pullAction !== action) return;
              page.pullAction = undefined;
              page.updateBinding();
              if (state.stack.at(-1)?.page !== page) return;
              if (!res.ok) return setNotice('warn', ${t('请使用手工交接', 'Use a manual handoff')}, res.error.message, session.id);
              if (withProposals) return setNotice('ok', ${t('已处理启动请求', 'Launch processed')},
                codex && page.autoDetect
                  ? ${t('新建可说「确认新增 model.box = xywh」，变更可说「确认把 model.box 从 xywh 改成 xyxy」。完成后查看私有候选。', 'Try “Confirmed: add model.box = xywh” or “Confirmed: change model.box from xywh to xyxy”. Then view private proposals.')}
                  : ${t('让 ', 'Ask the ')} + session.agent + ${t(' 根会话用 propose_update 提交已确认的新约定或变更，再点「查看私有候选」核对。', ' root session to submit a confirmed change with propose_update. Select View private proposals to check it.')}, session.id);
              setNotice('ok', start ? ${t('已处理启动请求', 'Start request processed')} : ${t('已处理停止请求', 'Stop request processed')},
                start ? ${t('连接后请在 ', 'After connecting, use the ')} + session.agent + ${t(' 根会话中调用 get_context，核对后用 acknowledge 逐项确认。', ' root session to call get_context, then review and acknowledge each item with acknowledge.')}
                  : ${t('保留读取许可与手工交接。', 'Read approvals and manual handoffs remain available.')}, session.id);
            });
            if (!withProposals) controls.append(button);
          }
        }
        if (compact) {
          compact.id = 'btn-compact-codex';
          compact.type = 'button';
          compact.addEventListener('click', () => {
            if (compact.isConnected && !compact.disabled) return compactCodex(page);
          });
          controls.append(compact);
        }
        idBanner.append(controls);
        if (grant) idBanner.append(grant);
        if (review) {
          const actions = element('div', 'btn-row');
          if (propose) {
            idBanner.append(element('div', 'field-hint', codex
              ? ${t('仅本地识别只检查授权后完成的新回合，不额外调用模型。提案默认关闭。最长 15 分钟，停止拉取即关闭。', 'Local detection checks only new, completed turns without extra model requests. Proposals are off by default. Access lasts up to 15 minutes or until you stop the pull.')}
              : ${t('提案默认关闭。单独确认后仅本次终端可提交，最长 15 分钟。停止拉取即关闭。', 'Proposals are off by default. Confirm separately for this terminal only, up to 15 minutes. Stop pull ends access.')}));
            actions.append(propose);
          }
          actions.append(review);
          idBanner.append(actions);
        }
        if (grant && membership) {
          idBanner.append(element('div', 'field-hint',
            ${t('候选不会自动发布。更改订阅或暂停后需重新授权。换绑、解绑或退组会清除候选。', 'Proposals stay private. Changing topics or pausing requires fresh consent. Unpairing, changing pairings or leaving the group clears proposals.')}));
        }
      }
      return idBanner;
    }

    function renderSessionProfile(page, session, membership) {
      const card = element('section', 'card');
      const form = element('form', 'card-body');
      let editVersion = 0;
      function edited() {
        editVersion++;
        state.draftDirty = true;
      }

      const nameField = element('label', 'field');
      nameField.append(element('span', 'field-label', ${t('会话名称', 'Session name')}));
      const nameInput = element('input', 'text-input');
      nameInput.maxLength = 36;
      nameInput.value = session.name;
      nameInput.addEventListener('input', edited);
      nameField.append(nameInput);

      const roleField = element('label', 'field');
      roleField.append(element('span', 'field-label', ${t('私有职责', 'Private role')}));
      const roleInput = element('input', 'text-input');
      roleInput.maxLength = 28;
      roleInput.value = session.role;
      roleInput.addEventListener('input', edited);
      roleField.append(roleInput);

      const fileField = element('label', 'field');
      fileField.append(element('span', 'field-label', ${t('角色文件名标签（可选，仅内部标签）', 'Role filename (optional internal label)')}));
      const fileInput = element('input', 'text-input');
      fileInput.maxLength = 50;
      fileInput.placeholder = ${t('例如：backend-role.md（不写入磁盘）', 'For example, backend-role.md (not written to disk)')};
      fileInput.value = session.fileLabel || '';
      fileInput.addEventListener('input', edited);
      fileField.append(fileInput, element('span', 'field-hint', ${t('仅允许单个 .md 文件名，禁止目录路径；不会触碰仓库 AGENTS.md。', 'Enter a single .md filename without a path. The project’s AGENTS.md stays untouched.')}));

      const rulesField = element('label', 'field');
      rulesField.append(element('span', 'field-label', ${t('私有会话规则（仅本会话可见）', 'Private session rules (this session only)')}));
      const rulesInput = element('textarea', 'textarea-input');
      rulesInput.maxLength = 1200;
      rulesInput.value = session.rules;
      rulesInput.addEventListener('input', edited);
      rulesField.append(rulesInput);

      const workField = element('label', 'field');
      workField.append(element('span', 'field-label', ${t('私有进度与下一步（L2 工作笔记）', 'Private progress and next steps (L2 notes)')}));
      const workInput = element('textarea', 'textarea-input');
      workInput.maxLength = 8000;
      workInput.value = session.workNote;
      workInput.addEventListener('input', edited);
      workField.append(workInput, element('span', 'field-hint', ${t('不会默认进入发布表单，也不共享给其他会话。', 'Private notes stay out of the publish form and are not shared with other sessions.')}));

      const mode = sessionModeField(session.agent, session.mode, edited);
      form.append(nameField, roleField, fileField, rulesField, workField, mode.field);

      const topicBoxes = [];
      if (membership) {
        const topicsField = element('div', 'field');
        topicsField.append(element('span', 'field-label', ${t('订阅主题（全不选即退订全部）', 'Subscribed topics (clear all to unsubscribe)')}));
        const grid = element('div', 'check-grid');
        for (const topic of TOPICS) {
          const label = element('label', 'check-item');
          const box = element('input');
          box.type = 'checkbox';
          box.value = topic.id;
          box.checked = membership.topics.includes(topic.id);
          box.addEventListener('change', edited);
          topicBoxes.push(box);
          label.append(box, element('span', undefined, topic.label));
          grid.append(label);
        }
        topicsField.append(grid);
        form.append(topicsField);
      }

      const saveBtn = element('button', 'primary-button full', ${t('保存角色与设置', 'Save role and settings')});
      saveBtn.type = 'submit';
      let saveReqId = nextRequestId('prof');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (state.stack.at(-1)?.page !== page || !form.isConnected || saveBtn.disabled) return;
        const submitted = editVersion;
        const revision = page.revision;
        saveBtn.disabled = true;
        const trimmedFile = fileInput.value.trim();
        const payload = {
          sessionId: session.id,
          name: nameInput.value,
          role: roleInput.value,
          rules: rulesInput.value,
          workNote: workInput.value,
          fileLabel: trimmedFile ? trimmedFile : null,
          mode: mode.select.value,
          ...(membership ? {
            groupId: membership.groupId,
            membershipId: membership.membershipId,
            topics: topicBoxes.filter(box => box.checked).map(box => box.value)
          } : {})
        };
        const res = await sendCollab('collab.saveProfile', payload, {
          requestId: saveReqId,
          expectedStateRevision: revision
        });
        if (state.stack.at(-1)?.page !== page || !form.isConnected) return;
        if (!res.ok) {
          saveBtn.disabled = false;
          if (res.error?.outcome !== 'unknown') saveReqId = nextRequestId('prof');
          setNotice('error', ${t('保存失败', 'Could not save')}, res.error?.code === 'CONFLICT'
            ? ${t('档案打开后协作数据已变化。请保留未保存的内容，返回并重新打开会话后再核对。', 'Collaboration data changed since you opened this profile. Keep edits, then go back and reopen the session to review.')}
            : res.error?.message || '');
          return;
        }
        saveReqId = nextRequestId('prof');
        state.stateRevision = Math.max(state.stateRevision, res.stateRevision);
        const reloaded = await sendCollab('collab.getSession', { sessionId: session.id });
        if (state.stack.at(-1)?.page !== page || !form.isConnected) return;
        saveBtn.disabled = false;
        const refreshed = sessionDetailPage(reloaded, session.id, page);
        // Only a replacement form can adopt another writer's revision.
        if (submitted === editVersion && refreshed && refreshed.revision >= res.stateRevision) {
          Object.assign(page, refreshed);
          state.draftDirty = false;
          renderWorkspace();
          setNotice('ok', ${t('已保存会话档案', 'Session profile saved')}, ${t('私有角色与订阅已更新。', 'Private role and subscriptions updated.')});
        } else {
          if (page.revision === revision && res.stateRevision === revision + 1) page.revision = res.stateRevision;
          if (refreshed?.revision === page.revision) {
            Object.assign(page, refreshed);
            if (session.agent === 'Claude Code') document.getElementById('session-binding')?.replaceWith(renderSessionBinding(page));
            if (page.inbox) replaceSessionInbox(page);
          }
          state.draftDirty = true;
          setNotice('warn', submitted !== editVersion ? ${t('仍有未保存的修改', 'Unsaved changes remain')} : ${t('保存后未能读取最新档案', 'Saved, but could not reload the latest profile')},
            ${t('已保留当前输入，请核对后再保存。', 'Your input is preserved. Review it before saving again.')});
        }
        await refreshCollaboration({ skipRevisions: true });
      });

      form.append(saveBtn);
      card.append(form);
      collabMain.append(card);

      renderSessionMembershipCard(page, session, membership);
      renderSessionContextCard(page, session, membership);
      if (membership && page.inbox) collabMain.append(renderSessionInboxCard(page));
    }

    function renderSessionMembershipCard(page, session, membership) {
      const memSec = section(${t('协作组归属', 'Group membership')}, membership ? membership.groupName : ${t('独立', 'Independent')});
      const memBody = element('div', 'card-body');
      if (!membership) {
        if (state.groups.length === 0) {
          memBody.append(element('div', 'field-hint', ${t('请先新建协作组，再将此独立会话加入。', 'Create a group first, then add this independent session.')}));
        } else {
          const targetSel = element('select', 'select-input');
          targetSel.setAttribute('aria-label', ${t('选择目标协作组', 'Select target group')});
          targetSel.id = 'session-group-target';
          fillGroupOptions(targetSel);
          const joinBtn = element('button', 'secondary-button', ${t('加入所选协作组', 'Join selected group')});
          joinBtn.type = 'button';
          joinBtn.addEventListener('click', () => requestNavigation(async () => {
            const res = await sendCollab('collab.join', {
              sessionId: session.id,
              groupId: targetSel.value,
              topics: ['model', 'api']
            }, { expectedStateRevision: page.revision });
            if (!res.ok) {
              setNotice('error', ${t('加入失败', 'Could not join group')}, res.error?.message || '');
              return;
            }
            state.stack = [];
            await refreshCollaboration({ groupId: targetSel.value });
            setNotice('ok', ${t('已加入协作组', 'Joined group')}, ${t('默认订阅模型设计与接口协议。', 'Default subscriptions include Model design and API contracts.')});
          }));
          memBody.append(targetSel, joinBtn);
        }
        if (!page.confirmDeleteSession) {
          const delSessBtn = element('button', 'secondary-button danger', ${t('删除独立会话', 'Delete independent session')});
          delSessBtn.id = 'btn-delete-session';
          delSessBtn.type = 'button';
          delSessBtn.addEventListener('click', () => requestNavigation(() => { page.confirmDeleteSession = true; renderWorkspace(); }));
          memBody.append(delSessBtn);
        } else {
          const warn = element('div', 'banner warn');
          warn.append(
            element('div', 'banner-title', ${t('确认删除独立会话「', 'Delete independent session “')} + session.name + ${t('」？', '”?')}),
            element('div', undefined, ${t('删除后该会话的私有职责、规则与工作笔记将被永久清除且不可恢复。', 'Deletion permanently removes this session’s private role, rules and work notes.')})
          );
          const row = element('div', 'btn-row');
          const confirmBtn = element('button', 'secondary-button danger', ${t('确认删除会话', 'Confirm deletion')});
          confirmBtn.id = 'btn-confirm-delete-session';
          confirmBtn.type = 'button';
          let delSessReqId = nextRequestId('dels');
          confirmBtn.addEventListener('click', () => requestNavigation(async () => {
            confirmBtn.disabled = true;
            const res = await sendCollab('collab.deleteSession', {
              sessionId: session.id
            }, { requestId: delSessReqId, expectedStateRevision: page.revision });
            confirmBtn.disabled = false;
            if (!res.ok) {
              if (res.error?.outcome !== 'unknown') delSessReqId = nextRequestId('dels');
              setNotice('error', ${t('删除会话失败', 'Could not delete session')}, res.error?.message || '');
              return;
            }
            delSessReqId = nextRequestId('dels');
            state.draftDirty = false;
            state.stack = [];
            setNotice('ok', ${t('已删除独立会话', 'Independent session deleted')}, session.name);
            await refreshCollaboration();
          }));
          const cancelBtn = element('button', 'secondary-button', ${t('取消', 'Cancel')});
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => requestNavigation(() => { page.confirmDeleteSession = false; renderWorkspace(); }));
          row.append(confirmBtn, cancelBtn);
          warn.append(row);
          memBody.append(warn);
        }
      } else {
        const otherGroups = state.groups.filter(g => g.id !== membership.groupId);
        if (otherGroups.length > 0) {
          const switchRow = element('div', 'btn-row');
          const switchSel = element('select', 'select-input');
          switchSel.setAttribute('aria-label', ${t('切换目标组', 'Select destination group')});
          switchSel.id = 'session-group-target';
          fillGroupOptions(switchSel, undefined, membership.groupId);
          const switchBtn = element('button', 'secondary-button', ${t('换组', 'Move to group')});
          switchBtn.type = 'button';
          switchBtn.addEventListener('click', () => requestNavigation(async () => {
            const res = await sendCollab('collab.switchGroup', {
              groupId: membership.groupId,
              membershipId: membership.membershipId,
              targetGroupId: switchSel.value,
              topics: membership.topics
            }, { expectedStateRevision: page.revision });
            if (!res.ok) {
              setNotice('error', ${t('换组失败', 'Could not move session')}, res.error?.message || '');
              return;
            }
            state.stack = [];
            await refreshCollaboration({ groupId: switchSel.value });
            setNotice('ok', ${t('已完成换组', 'Session moved')}, ${t('旧组许可已失效，新组成员已建立。', 'Old permissions expired. Membership in the new group is active.')});
          }));
          switchRow.append(switchSel, switchBtn);
          memBody.append(switchRow);
        }

        if (!page.confirmLeave) {
          const leaveBtn = element('button', 'secondary-button danger', ${t('移出当前组', 'Remove from current group')});
          leaveBtn.type = 'button';
          leaveBtn.addEventListener('click', () => requestNavigation(() => { page.confirmLeave = true; renderWorkspace(); }));
          memBody.append(leaveBtn);
        } else {
          const warn = element('div', 'banner warn');
          warn.append(
            element('div', 'banner-title', ${t('确认移出协作组？', 'Remove from group?')}),
            element('div', undefined, ${t('移出后：私有职责与工作笔记保留；已发布的组内历史保留；该组后续读取和接收许可立即失效，再次入组不继承旧许可。', 'Private roles, notes and published history are retained. Read and receipt permissions expire immediately and will not return if the session rejoins.')})
          );
          const row = element('div', 'btn-row');
          const confirmBtn = element('button', 'secondary-button danger', ${t('确认移出', 'Confirm removal')});
          confirmBtn.type = 'button';
          confirmBtn.addEventListener('click', () => requestNavigation(async () => {
            const res = await sendCollab('collab.leave', {
              groupId: membership.groupId,
              membershipId: membership.membershipId
            }, { expectedStateRevision: page.revision });
            if (!res.ok) {
              setNotice('error', ${t('移出失败', 'Could not remove session')}, res.error?.message || '');
              return;
            }
            setNotice('ok', ${t('已移出协作组', 'Removed from group')}, ${t('会话转为独立档案，私有职责已保留。', 'The session is now independent. Its private role is intact.')});
            state.stack = [];
            await refreshCollaboration();
          }));
          const cancelBtn = element('button', 'secondary-button', ${t('取消', 'Cancel')});
          cancelBtn.type = 'button';
          cancelBtn.addEventListener('click', () => requestNavigation(() => { page.confirmLeave = false; renderWorkspace(); }));
          row.append(confirmBtn, cancelBtn);
          warn.append(row);
          memBody.append(warn);
        }
      }
      memSec.append(memBody);
      collabMain.append(memSec);
    }

    function matchesInbox(data, sessionId, groupId, membershipId) {
      return data?.detail?.session?.id === sessionId && data.detail.membership?.groupId === groupId &&
        data.detail.membership.membershipId === membershipId && data.inbox?.membershipId === membershipId;
    }

    function replaceSessionInbox(page) {
      document.getElementById('session-inbox')?.replaceWith(renderSessionInboxCard(page));
      if (isAntigravity(page.detail.session.agent)) {
        document.getElementById('session-binding')?.replaceWith(renderSessionBinding(page));
      }
    }

    // Refresh evidence and full counts independently of the editable form and its save baseline.
    async function refreshSessionInbox(page) {
      const { session, membership } = page.detail;
      const inbox = page.inbox;
      const request = page.inboxRequest = {};
      const res = await sendCollab('collab.getSession', { sessionId: session.id });
      if (state.stack.at(-1)?.page !== page || page.inbox !== inbox || page.inboxRequest !== request) return;
      if (!res.ok || !Number.isSafeInteger(res.stateRevision) ||
          res.stateRevision < Math.max(page.revision, page.inboxRevision, state.stateRevision) ||
          !matchesInbox(res.data, session.id, membership.groupId, membership.membershipId)) {
        delete inbox.pendingCounts;
        setNotice('warn', ${t('未能更新接收记录', 'Could not update receipt history')}, ${t('请保留草稿，重新打开会话核对。', 'Keep your draft and reopen the session to review.')});
      } else {
        const fresh = res.data.inbox;
        page.inbox = res.stateRevision === page.inboxRevision && inbox.items.length > fresh.items.length
          ? { ...fresh, items: mergePage(inbox.items, fresh.items, 'seq'), nextCursor: inbox.nextCursor } : fresh;
        page.inboxRevision = state.stateRevision = res.stateRevision;
      }
      replaceSessionInbox(page);
      if (session.agent === 'Claude Code') page.updateBinding?.();
    }

    async function refreshReceiptParent(parent, member) {
      const res = await sendCollab('collab.getSession', { sessionId: member.sessionId });
      if (!state.stack.some(entry => entry.page === parent)) return;
      const visible = state.stack.at(-1)?.page === parent;
      if (visible && hasDraft()) return;
      const refreshed = sessionDetailPage(res, member.sessionId, parent);
      if (!refreshed || !matchesInbox(res.data, member.sessionId, member.groupId, member.membershipId)) {
        setNotice('warn', ${t('已接收，未能刷新会话详情', 'Receipt recorded, but session details could not be refreshed')}, ${t('请重新打开详情查看最新记录。', 'Reopen the details to see updated records.')});
        return;
      }
      Object.assign(parent, refreshed);
      if (visible) renderWorkspace();
    }

    function pendingTotal(counts) {
      return counts.approval + counts.verify + counts.blocked;
    }

    function renderSessionInboxCard(page) {
      const { session, membership } = page.detail;
      const inbox = page.inbox;
      const inboxSec = section(${t('接收记录', 'Receipt history')}, inbox.counts.received + '/' + inbox.counts.total + ${t(' 已接收', ' received')});
      inboxSec.id = 'session-inbox';
      if (currentSessionInbox(page)) {
      const label = inbox.pendingCounts ? ${t('待办 ', 'Tasks (')} + pendingTotal(inbox.pendingCounts) + ${t(' 项', ')')} : ${t('查看待办', 'View tasks')};
        inboxSec.firstChild.append(revisionButton('btn-session-pending', label, button => pushPage({
          kind: 'pending', groupId: membership.groupId, membershipId: membership.membershipId,
          sessionId: session.id, name: session.name
        }, button), 'link-button'));
        if (inbox.pendingCounts) {
          const { approval, verify, blocked } = inbox.pendingCounts;
          inboxSec.append(element('div', 'card-body field-hint',
            ${t('待批准 ', 'Awaiting approval ')} + approval + ${t(' · 待核实 ', ' · Needs verification ')} + verify + ${t(' · 前置失效 ', ' · Invalid prerequisite ')} + blocked));
        }
        if (inbox.counts.total > inbox.counts.received && !sessionPaused(page)) {
          inboxSec.firstChild.append(revisionButton('btn-session-handoff', ${t('核实与交接', 'Verify and hand off')},
            button => openMemberChecklist(membership.groupId, {
              membershipId: membership.membershipId, sessionId: session.id, name: session.name, agent: session.agent
            }, button), 'link-button'));
        }
      }
      const list = element('div', 'row-list');
      if (inbox.items.length === 0) {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', ${t('当前订阅下暂无生效修订。', 'No active revisions for these subscriptions.')}));
        list.append(note);
      } else {
        for (const item of inbox.items) {
          const row = element('button', 'list-row');
          row.id = 'session-inbox-rev-' + item.seq;
          row.type = 'button';
          row.addEventListener('click', () => openRevisionDetail(membership.groupId, item.seq, row));
          const head = element('div', 'row-head');
          head.append(
            element('span', 'row-title', 'v' + item.seq + ' · ' + item.title),
            element('span', 'tag' + (item.state === 'received' ? ' ok' : item.risk === 'critical' ? ' critical' : ''), inboxStateLabel(item, session.agent))
          );
          row.append(head, element('div', 'row-sub', topicLabel(item.topic) + approvalLabel(item, session.agent)));
          list.append(row);
          if (!isAntigravity(session.agent) && item.approvalExpiresAtMs > Date.now()) {
            const revoke = element('button', 'link-button', ${t('撤销 v', 'Revoke v')} + item.seq + ${t(' 读取许可', ' read access')});
            revoke.id = 'revoke-approval-' + item.seq;
            revoke.type = 'button';
            revoke.addEventListener('click', async () => {
              if (state.stack.at(-1)?.page !== page || page.inbox !== inbox || revoke.disabled) return;
              revoke.disabled = true;
              const revision = page.inboxRevision;
              const res = await sendCollab('collab.revokeApproval', {
                groupId: membership.groupId, membershipId: membership.membershipId, seq: item.seq
              }, { expectedStateRevision: revision });
              if (state.stack.at(-1)?.page !== page || page.inbox !== inbox) return;
              revoke.disabled = false;
              if (!res.ok || page.inboxRevision !== revision) {
                return setNotice('warn', ${t('请重新核对读取许可', 'Review read access')}, res.error?.message || ${t('会话已变化。', 'Session changed.')});
              }
              const recount = Boolean(inbox.pendingCounts);
              delete inbox.pendingCounts;
              delete item.approvalExpiresAtMs;
              // Only our own revocation can advance an otherwise current form.
              if (page.revision === revision) page.revision = res.stateRevision;
              page.inboxRevision = res.stateRevision;
              state.stateRevision = Math.max(state.stateRevision, res.stateRevision);
              inboxSec.replaceWith(renderSessionInboxCard(page));
              setNotice('ok', ${t('已撤销 v', 'Revoked v')} + item.seq + ${t(' 读取许可', ' read access')}, ${t('原接收记录保持不变。', 'Existing receipt records are unchanged.')});
              if (recount) await refreshSessionInbox(page);
            });
            list.append(revoke);
          }
        }
      }
      inboxSec.append(list);
      if (inbox.nextCursor) {
        const more = element('button', 'secondary-button', ${t('加载更早接收记录', 'Load older receipts')});
        more.id = 'btn-more-inbox';
        more.type = 'button';
        more.addEventListener('click', async () => {
          more.disabled = true;
          const res = await sendCollab('collab.getSession', { sessionId: session.id, beforeSeq: inbox.nextCursor });
          if (state.stack.at(-1)?.page !== page || page.inbox !== inbox || !more.isConnected) return;
          more.disabled = false;
          if (!res.ok || res.stateRevision !== page.inboxRevision ||
              !matchesInbox(res.data, session.id, membership.groupId, membership.membershipId)) {
            setNotice('error', ${t('读取接收记录失败', 'Could not load receipt history')}, res.error?.message || ${t('会话已更新，请重新打开详情。', 'Session updated. Reopen the details.')});
            return;
          }
          page.inbox = { ...res.data.inbox, items: mergePage(inbox.items, res.data.inbox.items, 'seq') };
          inboxSec.replaceWith(renderSessionInboxCard(page));
        });
        inboxSec.append(more);
      }
      return inboxSec;
    }
`);

export const COLLAB_SESSION_PAGES_SCRIPT = /* @__PURE__ */ collabSessionPagesScript();
