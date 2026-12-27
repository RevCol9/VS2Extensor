export const COLLAB_CONTEXT_PAGES_SCRIPT = `
    function renderSessionContextCard(page, session, membership) {
      const ctxState = page.contextState || { epoch: 0, needsRestore: false, openBlockers: [] };
      const openBlockers = (ctxState.openBlockers || []).filter(item => item.status === 'open');
      const noteText = ctxState.needsRestore
        ? '代次 #' + ctxState.epoch + ' · 待恢复'
        : '代次 #' + ctxState.epoch;
      const sec = section('上下文与压缩恢复', noteText);
      const body = element('div', 'card-body');

      const statusRow = element('div', 'btn-row');
      statusRow.append(
        element('span', 'tag' + (ctxState.needsRestore ? ' critical' : ' ok'), ctxState.needsRestore ? '检测到新代次 · 待恢复' : '当前代次 #' + ctxState.epoch),
        element('span', 'tag', '当前仅支持手动恢复')
      );
      if (ctxState.latestRestore) {
        const lr = ctxState.latestRestore;
        const stLabel = lr.status === 'confirmed' ? '已确认恢复' : lr.status === 'handed_off' ? '已交接待确认' : '已生成待核实';
        statusRow.append(element('span', 'tag', '最近: #' + lr.epoch + ' ' + stLabel));
      }
      body.append(statusRow);
      if (ctxState.needsRestore && ctxState.missingCheckpoint) {
        const saved = ctxState.lastSavedAtMs == null ? '未知' : new Date(ctxState.lastSavedAtMs).toLocaleString();
        body.append(element('div', 'field-hint', '未记录本次压缩前保存。最近本地保存时间 ' + saved + '。恢复前请核对任务进度。'));
      }

      const blockerTitle = element('div', 'field-label', '未关闭阻塞清单（keep-until-closed · ' + openBlockers.length + '/12）');
      body.append(blockerTitle);
      if (openBlockers.length === 0) {
        body.append(element('div', 'field-hint', '暂无未关闭阻塞。重要待确认问题可登记在此，跨代压缩保留直至关闭。'));
      } else {
        const bList = element('div', 'row-list');
        for (const item of openBlockers) {
          const row = element('div', 'static-row');
          const head = element('div', 'row-head');
          head.append(element('span', 'row-title', item.text));
          const closeBtn = element('button', 'link-button', '关闭');
          closeBtn.type = 'button';
          closeBtn.setAttribute('aria-label', '关闭阻塞项：' + item.text);
          closeBtn.addEventListener('click', () => requestNavigation(async () => {
            const nextBlockers = (ctxState.openBlockers || []).map(entry =>
              entry.id === item.id
                ? { ...entry, status: 'closed', lastTouchedEpoch: ctxState.epoch }
                : entry
            );
            const res = await sendCollab('collab.saveBlockers', {
              sessionId: session.id,
              blockers: nextBlockers
            }, { expectedStateRevision: page.revision });
            if (!res.ok) {
              setNotice('error', '更新阻塞清单失败', res.error?.message || '');
              return;
            }
            page.revision = state.stateRevision = res.stateRevision;
            ctxState.openBlockers = nextBlockers;
            page.contextState = ctxState;
            setNotice('ok', '已关闭阻塞项', item.text);
            renderWorkspace();
          }));
          head.append(closeBtn);
          row.append(head, element('div', 'field-hint', '创建于代次 #' + item.createdEpoch));
          bList.append(row);
        }
        body.append(bList);
      }

      const addRow = element('div', 'search-row');
      const blockerInput = element('input', 'text-input');
      blockerInput.id = 'input-new-blocker';
      blockerInput.value = page.blockerDraft || '';
      blockerInput.addEventListener('input', () => { page.blockerDraft = blockerInput.value; });
      blockerInput.maxLength = 200;
      blockerInput.placeholder = '记录待确认阻塞（跨代保留）...';
      blockerInput.setAttribute('aria-label', '新增未关闭阻塞');
      const addBlockerBtn = element('button', 'secondary-button', '添加');
      addBlockerBtn.id = 'btn-add-blocker';
      addBlockerBtn.type = 'button';
      addBlockerBtn.addEventListener('click', async () => {
        if (state.draftDirty) return requestNavigation(() => addBlockerBtn.click());
        const textVal = blockerInput.value.trim();
        if (!textVal) return;
        const currentList = (ctxState.openBlockers || []).filter(entry => entry.status === 'open');
        if (currentList.length >= 12) {
          setNotice('warn', '阻塞清单已达上限', '最多保留 12 条未关闭阻塞，请先关闭已解决项。');
          return;
        }
        const nextBlockers = currentList.concat([{
          id: 'blk-' + Date.now().toString(36),
          text: textVal,
          createdEpoch: ctxState.epoch,
          lastTouchedEpoch: ctxState.epoch,
          status: 'open'
        }]);
        addBlockerBtn.disabled = true;
        const res = await sendCollab('collab.saveBlockers', {
          sessionId: session.id,
          blockers: nextBlockers
        }, { expectedStateRevision: page.revision });
        addBlockerBtn.disabled = false;
        if (!res.ok) {
          setNotice('error', '保存阻塞失败', res.error?.message || '');
          return;
        }
        page.revision = state.stateRevision = res.stateRevision;
        ctxState.openBlockers = nextBlockers;
        page.contextState = ctxState;
        if (page.blockerDraft?.trim() === textVal) delete page.blockerDraft;
        setNotice('ok', '已登记未关闭阻塞', textVal);
        renderWorkspace();
      });
      addRow.append(blockerInput, addBlockerBtn);
      body.append(addRow);

      const actionRow = element('div', 'btn-row');
      const restoreBtn = element('button', 'primary-button', '手动恢复预览');
      restoreBtn.id = 'btn-open-restore';
      restoreBtn.type = 'button';
      restoreBtn.addEventListener('click', () => pushPage({
        kind: 'restorePreview',
        sessionId: session.id,
        sessionName: session.name,
        budgetMode: 'default',
        preview: null,
        loading: false
      }, restoreBtn));

      const handoffBtn = element('button', 'secondary-button', '跨工具接续');
      handoffBtn.id = 'btn-open-handoff';
      handoffBtn.type = 'button';
      handoffBtn.addEventListener('click', () => pushPage({
        kind: 'handoffTool',
        sourceSession: session,
        membership,
        targetMode: 'new',
        targetSessionId: '',
        targetAgent: AGENTS.find(a => a !== session.agent) || AGENTS[0],
        targetName: session.name + ' (接续)',
        targetRole: '',
        includeRole: true,
        includeBlockers: true,
        includeAgreements: true,
        includeWorkNote: false,
        preview: null
      }, handoffBtn));
      actionRow.append(restoreBtn, handoffBtn);
      body.append(actionRow);

      sec.append(body);
      collabMain.append(sec);
    }

    // The chooser contains metadata only. A selection narrows the task, never grants access.
    function renderScopePicker(page, request) {
      const picker = section('选择本次核对范围');
      picker.id = 'handoff-preview';
      const panel = element('div', 'card-body');
      const selected = page.scopeSelection ??= new Set();
      const { items, nextCursor } = page.preview.scopePage;
      panel.append(element('div', 'field-hint',
        '历史较长，请选择本次任务相关的修订。自动检查已知前置，合计最多 100 项。其他历史和失效提醒不会纳入。'));
      const action = element('button', 'primary-button full');
      action.id = 'btn-scope-preview';
      action.type = 'button';
      function update() {
        action.textContent = '核对所选范围（' + selected.size + ' 项）';
        action.disabled = !selected.size;
      }
      for (const item of items) {
        const label = element('label', 'check-item');
        const box = element('input');
        box.type = 'checkbox';
        box.id = 'scope-seq-' + item.seq;
        box.checked = selected.has(item.seq);
        box.addEventListener('change', () => {
          if (box.checked && selected.size >= 100) {
            box.checked = false;
            return setNotice('warn', '最多选 100 项', '请按任务分步核对。');
          }
          if (box.checked) selected.add(item.seq);
          else selected.delete(item.seq);
          update();
        });
        label.append(box, element('span', undefined, 'v' + item.seq + ' · ' + topicLabel(item.topic) +
          ' · ' + revisionStatusLabel(item.status) + (item.risk === 'critical' ? ' · 关键' : '')));
        panel.append(label);
      }
      const buttons = element('div', 'btn-row');
      if (nextCursor) buttons.append(scopeButton('更早的修订', () => request({ beforeSeq: nextCursor })));
      buttons.append(scopeButton('回到最新', () => request({ beforeSeq: Number.MAX_SAFE_INTEGER })));
      buttons.append(scopeButton('清空勾选', () => {
        selected.clear();
        renderWorkspace();
      }));
      update();
      action.addEventListener('click', () => {
        if (!selected.size || action.disabled) return;
        action.disabled = true;
        return request({ taskRequiredSeqs: Array.from(selected).sort((a, b) => a - b) });
      });
      panel.append(buttons, action);
      picker.append(panel);
      collabMain.append(picker);
    }

    function scopeButton(label, run) {
      const button = element('button', 'secondary-button', label);
      button.type = 'button';
      button.addEventListener('click', run);
      return button;
    }

    // An otherwise valid selection can exceed the batch limit after adding prerequisites.
    function retryScope(page, scopePage, error) {
      if (!scopePage || error?.code !== 'INVALID_INPUT') return false;
      page.preview = { scopePage };
      setNotice('warn', '请缩小核对范围', '所选修订及其前置合计最多 100 项，请减少勾选后重试。');
      renderWorkspace();
      return true;
    }

    async function loadRestorePreview(page, scope = {}) {
      if (page.loading || page.saving) return;
      page.loading = true;
      page.copyRevision = undefined;
      page.requiresRefresh = false;
      const previousScope = scope.taskRequiredSeqs && page.preview?.scopePage;
      page.preview = null;
      renderWorkspace();
      const budgetTokens = page.budgetMode === '800'
        ? 800
        : page.budgetMode === '500'
          ? 500
          : undefined;
      const res = await sendCollab('collab.restorePreview', {
        sessionId: page.sessionId, ...scope,
        ...(budgetTokens !== undefined ? { budgetTokens } : {})
      }, scope.beforeSeq || scope.taskRequiredSeqs ? { expectedStateRevision: page.scopeRevision } : undefined);
      page.loading = false;
      if (state.stack.at(-1)?.page !== page) return;
      if (!res.ok) {
        if (retryScope(page, previousScope, res.error)) return;
        page.requiresRefresh = true;
        setNotice('error', '生成恢复预览失败', res.error?.message || '');
        renderWorkspace();
        return;
      }
      if (page.scopeRevision !== res.stateRevision) page.scopeSelection = undefined;
      page.scopeRevision = res.stateRevision;
      page.restoreScope = scope;
      state.stateRevision = res.stateRevision;
      page.preview = res.data;
      renderWorkspace();
    }

    function renderContextBudget(container, preview) {
      const overflow = preview.status === 'CONTEXT_REQUIRED_OVERFLOW';
      if (preview.breakdown?.length) {
        const names = {
          frame: preview.seqs ? '交接说明与目标' : '参考框架与标题',
          warning: '失效与阻塞提醒', role: '角色与规则', task: '任务与未关闭阻塞',
          prerequisite: '共享前置（已去重）', agreement: '其余约定',
          optional: '可选参考', omissions: '省略说明'
        };
        const cost = (tokens, bytes) => '约 ' + tokens + ' Token · ' + bytes + ' B';
        const total = overflow ? cost(preview.requiredTokens, preview.requiredBytes)
          : cost(preview.estimatedTokens, preview.byteLength);
        const details = element('details');
        details.open = overflow;
        details.append(element('summary', 'row-title', '上下文预算 · ' + (overflow ? '必需内容 ' : '') + total));
        const limits = [];
        if (preview.effectiveTokenBudget !== undefined) limits.push(preview.effectiveTokenBudget + ' Token');
        if (preview.effectiveByteBudget !== undefined) limits.push(preview.effectiveByteBudget + ' B');
        const method = preview.estimationMethod === 'custom-tokenizer' ? '按分词器估算' : '按 UTF-8 字节估算';
        details.append(element('div', 'field-hint', method + (limits.length ? ' · 上限 ' + limits.join(' / ') : '')));
        for (const part of preview.breakdown) {
          const row = element('div', 'row-head');
          const required = part.kind !== 'optional' && part.kind !== 'omissions';
          row.append(element('span', undefined, (required ? '必需 · ' : '') + names[part.kind]),
            element('span', 'field-hint', cost(part.estimatedTokens, part.byteLength)));
          details.append(row);
        }
        container.append(details);
      }
      if (preview.omissions?.length) {
        const labels = {
          PAUSED: '已暂停接收', NOT_AUTHORIZED: '授权不足', APPROVAL_REQUIRED: '尚未确认', NOT_VISIBLE: '不可见',
          SUPERSEDED_OR_WITHDRAWN: '已失效或撤回', EVIDENCE_INVALID: '证据失效',
          MISSING_PREREQUISITE: '前置缺失', DEPENDENCY_CYCLE: '循环依赖',
          BUDGET_EXCEEDED: '预算不足', PRIVATE_NOT_SELECTED: '未选择私有笔记'
        };
        const reasons = element('details');
        reasons.open = preview.omissions.length <= 3;
        reasons.append(element('summary', 'row-title', '未纳入的原因 · ' + preview.omissions.length + ' 项'));
        for (const item of preview.omissions) {
          const label = labels[item.reason];
          reasons.append(element('div', 'field-hint', label ? label + ' · ' + item.message : item.message));
        }
        container.append(reasons);
      }
    }

    function renderRestorePreviewPage(page, focusHeading) {
      collabMain.append(pageHeader('手动恢复预览' + (page.preview?.sessionName ? ' · ' + page.preview.sessionName : ''), focusHeading));

      const ctrlCard = element('section', 'card');
      const ctrlBody = element('div', 'card-body');
      const budgetField = element('label', 'field');
      budgetField.append(element('span', 'field-label', '恢复预算上限'));
      const budgetSel = element('select', 'select-input');
      budgetSel.id = 'select-restore-budget';
      budgetSel.setAttribute('aria-label', '选择恢复预算上限');
      for (const opt of [
        { v: 'default', l: '默认（最多 32 KiB）' },
        { v: '800', l: '紧凑（800 Token 估算上限）' },
        { v: '500', l: '极简（500 Token 估算上限）' }
      ]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (page.budgetMode === opt.v) node.selected = true;
        budgetSel.append(node);
      }
      budgetSel.addEventListener('change', () => {
        page.budgetMode = budgetSel.value;
        void loadRestorePreview(page, page.restoreScope);
      });
      budgetSel.disabled = page.loading || page.saving;
      budgetField.append(budgetSel, element('span', 'field-hint', '普通恢复仅重载本会话已知有效约定，不混入待确认项，也不修改未读状态。'));
      ctrlBody.append(budgetField);
      if (page.requiresRefresh || page.copyRevision !== undefined ||
          page.preview?.warnings?.some(w => w.kind === 'subject_pending_update')) {
        const retry = element('button', 'secondary-button', '重新生成恢复预览');
        retry.id = 'btn-refresh-restore';
        retry.type = 'button';
        retry.addEventListener('click', () => {
          if (!page.saving) void loadRestorePreview(page);
        });
        ctrlBody.append(retry);
      }
      ctrlCard.append(ctrlBody);
      collabMain.append(ctrlCard);

      if (page.requiresRefresh) return;
      if (!page.preview && !page.loading) {
        void loadRestorePreview(page);
        return;
      }
      if (page.loading || !page.preview) {
        collabMain.append(element('div', 'loading', '正在按当前快照生成恢复计划...'));
        return;
      }

      const pv = page.preview;
      if (pv.scopePage) return renderScopePicker(page, scope => loadRestorePreview(page, scope));
      if (page.restoreScope?.taskRequiredSeqs || pv.status === 'CONTEXT_REQUIRED_OVERFLOW') {
        ctrlBody.append(scopeButton('重新选择修订范围', () => loadRestorePreview(page, { beforeSeq: Number.MAX_SAFE_INTEGER })));
      }
      const metaCard = element('section', 'card');
      const metaBody = element('div', 'card-body');
      const tags = element('div', 'btn-row');
      tags.append(
        element('span', 'tag', '代次 #' + pv.epoch),
        element('span', 'tag', '必要包 ' + pv.requiredBytes + ' B / ~' + pv.requiredTokens + ' Token'),
        element('span', 'tag', pv.estimationMethod === 'custom-tokenizer' ? '精确分词' : 'UTF-8 估算'),
        element('span', 'tag', '耗时 ' + pv.assemblyDurationMs + ' ms')
      );
      if (pv.redactions > 0) {
        tags.append(element('span', 'tag critical', '已脱敏 ' + pv.redactions + ' 处凭证'));
      }
      metaBody.append(tags);
      renderContextBudget(metaBody, pv);
      metaBody.append(element('div', 'field-hint', '摘要指纹：' + pv.digest.slice(0, 16) + ' · 状态版本 r' + pv.stateRevision));
      metaCard.append(metaBody);
      collabMain.append(metaCard);

      if (pv.warnings && pv.warnings.length > 0) {
        const wBox = element('div', 'banner warn');
        wBox.append(element('div', 'banner-title', '关键失效与阻塞提醒'));
        for (const w of pv.warnings) {
          wBox.append(element('div', undefined, '• ' + w.message));
        }
        collabMain.append(wBox);
      }

      if (pv.status === 'CONTEXT_REQUIRED_OVERFLOW') {
        const ovBox = element('div', 'banner error');
        ovBox.append(
          element('div', 'banner-title', '必要恢复包超出当前预算上限（已拒绝自动交接）'),
          element('div', undefined, '必要内容约 ' + pv.requiredTokens + ' Token（' + pv.requiredBytes + ' B），超过所选上限 ' + (pv.effectiveTokenBudget && pv.requiredTokens > pv.effectiveTokenBudget ? pv.effectiveTokenBudget + ' Token' : pv.effectiveByteBudget + ' B') + '。请调整预算或缩小修订范围，系统不会切断半条约定。')
        );
        collabMain.append(ovBox);
      } else {
        const textSec = section('受控恢复正文', pv.byteLength + ' B · ' + pv.includedSeqs.length + ' 条约定');
        const textBody = element('div', 'card-body');
        textBody.append(element('pre', 'pre-box', pv.text));

        const actions = element('div', 'btn-row');
        const copyBtn = element('button', 'primary-button', '复制恢复正文');
        copyBtn.id = 'btn-copy-restore';
        copyBtn.type = 'button';
        const confirmBtn = element('button', 'secondary-button', '确认本代已恢复');
        confirmBtn.id = 'btn-confirm-restore';
        confirmBtn.type = 'button';
        function setSaving(saving) {
          page.saving = saving;
          budgetSel.disabled = saving;
          copyBtn.disabled = saving || page.copyRevision !== undefined;
          confirmBtn.disabled = saving;
        }
        function beginRestoreWrite() {
          if (page.saving || page.requiresRefresh || page.preview !== pv || state.stack.at(-1)?.page !== page) return false;
          // Re-read on return even if the write outcome is unknown or the preview is regenerated.
          const parent = state.stack.at(-2)?.page;
          if (parent?.kind === 'sessionDetail' && parent.detail.session.id === pv.sessionId) {
            parent.restoreReload = 'pending';
          }
          setSaving(true);
          return true;
        }
        setSaving(Boolean(page.saving));
        copyBtn.addEventListener('click', async () => {
          if (page.copyRevision !== undefined || !beginRestoreWrite()) return;
          const res = await sendCollab('collab.copyRestore', { previewId: pv.previewId });
          setSaving(false);
          if (page.preview !== pv || state.stack.at(-1)?.page !== page) return;
          if (!res.ok) {
            if (res.error?.clipboardWritten) {
              page.requiresRefresh = true;
              const reason = res.error.outcome === 'unknown' ? '交接记录保存结果未知' : '交接记录未保存';
              setNotice('warn', '正文已复制，' + reason, '请先重新生成预览，核对内容后再使用剪贴板中的正文。');
              renderWorkspace();
            } else if (res.error?.code === 'PREVIEW_STALE') {
              setNotice('warn', '恢复预览已过期', res.error.message);
              void loadRestorePreview(page);
            } else {
              setNotice('error', '复制恢复正文失败', res.error?.message || '');
            }
            return;
          }
          page.copyRevision = res.stateRevision;
          state.stateRevision = res.stateRevision;
          setNotice('ok', '已复制恢复正文', '请粘贴给目标会话后，独立点击「确认本代已恢复」。');
          renderWorkspace();
        });

        let confirmReqId = nextRequestId('crst');
        confirmBtn.addEventListener('click', async () => {
          if (!beginRestoreWrite()) return;
          // A later background snapshot must not silently authorize an older preview.
          const res = await sendCollab('collab.confirmRestore', {
            sessionId: pv.sessionId,
            epoch: pv.epoch,
            planDigest: pv.digest,
            byteLength: pv.byteLength,
            omittedCount: pv.omissions.length
          }, { requestId: confirmReqId, expectedStateRevision: page.copyRevision ?? pv.stateRevision });
          setSaving(false);
          if (page.preview !== pv || state.stack.at(-1)?.page !== page) return;
          if (!res.ok) {
            if (res.error?.outcome !== 'unknown') confirmReqId = nextRequestId('crst');
            if (res.error?.code === 'CONFLICT') {
              page.requiresRefresh = true;
              setNotice('warn', '会话状态已变化', '请重新生成恢复预览，核对最新内容后再确认。');
              renderWorkspace();
              return;
            }
            setNotice('error', '确认恢复失败', res.error?.message || '');
            return;
          }
          state.stateRevision = res.stateRevision;
          setNotice('ok', '已确认代次 #' + pv.epoch + ' 恢复完成', '历史恢复记录已登记。');
          popPage();
        });
        actions.append(copyBtn, confirmBtn);
        textBody.append(actions);
        if (page.copyRevision !== undefined) {
          textBody.append(element('div', 'field-hint', '状态：已复制到剪贴板，等待用户独立确认恢复完成。'));
        }
        textSec.append(textBody);
        collabMain.append(textSec);
      }
    }

    function renderHandoffToolPage(page, focusHeading) {
      const src = page.sourceSession;
      collabMain.append(pageHeader('跨工具接续' + (page.preview?.sourceSessionName ? ' · 源自 ' + page.preview.sourceSessionName : ''), focusHeading));

      const card = element('section', 'card');
      const body = element('div', 'card-body');

      // Step 1: Target first (M05-07.1)
      const modeField = element('label', 'field');
      modeField.append(element('span', 'field-label', '1. 选择接续目标方式'));
      const modeSel = element('select', 'select-input');
      modeSel.id = 'select-handoff-mode';
      modeSel.setAttribute('aria-label', '选择接续目标方式');
      for (const opt of [
        { v: 'new', l: '新建独立目标身份（不继承源授权与回执）' },
        { v: 'existing', l: '交接给已有会话（保留目标原有职责不覆盖）' }
      ]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (page.targetMode === opt.v) node.selected = true;
        modeSel.append(node);
      }
      modeSel.addEventListener('change', () => {
        invalidateHandoff();
        page.targetMode = modeSel.value;
        renderWorkspace();
      });
      modeField.append(modeSel);
      body.append(modeField);

      if (page.targetMode === 'new') {
        const agentField = element('label', 'field');
        agentField.append(element('span', 'field-label', '目标 Agent 工具'));
        const agentSel = element('select', 'select-input');
        agentSel.id = 'select-handoff-agent';
        for (const agent of AGENTS) {
          const opt = element('option', undefined, agent);
          opt.value = agent;
          if (page.targetAgent === agent) opt.selected = true;
          agentSel.append(opt);
        }
        agentSel.addEventListener('change', () => {
          invalidateHandoff();
          page.targetAgent = agentSel.value;
          renderWorkspace();
        });
        agentField.append(agentSel);

        const nameField = element('label', 'field');
        nameField.append(element('span', 'field-label', '新目标会话名'));
        const nameInput = element('input', 'text-input');
        nameInput.id = 'input-handoff-name';
        nameInput.maxLength = 36;
        nameInput.value = page.targetName || '';
        nameInput.addEventListener('input', () => { page.targetName = nameInput.value; invalidateHandoff(); });
        nameField.append(nameInput);

        const roleField = element('label', 'field');
        roleField.append(element('span', 'field-label', '新目标职责（必填）'));
        const roleInput = element('input', 'text-input');
        roleInput.id = 'input-handoff-role';
        roleInput.maxLength = 28;
        roleInput.value = page.targetRole || '';
        roleInput.placeholder = '例如，核对接口和测试结果';
        roleInput.addEventListener('input', () => { page.targetRole = roleInput.value; invalidateHandoff(); });
        roleField.append(roleInput);

        body.append(agentField, nameField, roleField);
      } else {
        const candidates = [];
        function addCandidate(id, name, agent, group) {
          if (id === src.id) return;
          const preview = page.preview?.targetSessionId === id ? page.preview : undefined;
          const label = (preview?.targetName ?? name) + ' #' + shortId(id) + ' · ' + (preview?.targetAgent ?? agent) + group;
          candidates.push({ id, label, agent });
        }
        for (const m of (state.activeGroup?.members || [])) {
          addCandidate(m.sessionId, m.name, m.agent, '（组内）');
        }
        for (const s of (state.independentSessions || [])) {
          addCandidate(s.id, s.name, s.agent, '（独立）');
        }
        const targetField = element('label', 'field');
        targetField.append(element('span', 'field-label', '选择已有目标会话'));
        const missing = page.targetSessionId && !candidates.some(c => c.id === page.targetSessionId);
        if (missing) {
          page.preview = null;
          page.loadingRequest = null;
        }
        if (candidates.length === 0) {
          targetField.append(element('div', 'field-hint', '当前列表没有其他可选会话。'));
        } else {
          if (!page.targetSessionId) {
            page.targetSessionId = candidates[0].id;
            page.targetAgent = candidates[0].agent;
          }
          const tSel = element('select', 'select-input');
          tSel.id = 'select-handoff-existing';
          if (missing) {
            const placeholder = element('option', undefined, '原目标未加载，请继续加载或重新选择');
            placeholder.disabled = placeholder.selected = true;
            tSel.append(placeholder);
          }
          for (const c of candidates) {
            const opt = element('option', undefined, c.label);
            opt.value = c.id;
            if (page.targetSessionId === c.id) opt.selected = true;
            tSel.append(opt);
          }
          tSel.addEventListener('change', () => {
            invalidateHandoff();
            page.targetSessionId = tSel.value;
            const found = candidates.find(c => c.id === tSel.value);
            if (found) page.targetAgent = found.agent;
            renderWorkspace();
          });
          targetField.append(tSel);
        }
        body.append(targetField);
        if (state.activeGroup?.nextMemberCursor) body.append(memberPageButton(state.activeGroup, page));
        if (state.nextIndependentCursor) body.append(independentPageButton(page));
        if (missing || !candidates.length) {
          card.append(body);
          collabMain.append(card);
          return;
        }
      }

      // Step 2: Explicit inclusion toggles (private workNote OFF by default per M05-07.1)
      const optField = element('div', 'field');
      optField.append(element('span', 'field-label', '2. 勾选移交内容（私有笔记默认不选，禁止复制他人规则）'));
      const grid = element('div', 'check-grid');
      for (const item of [
        { key: 'includeRole', label: '职责说明' },
        { key: 'includeBlockers', label: '未关闭阻塞' },
        { key: 'includeAgreements', label: '同组共享约定' },
        { key: 'includeWorkNote', label: '源私有工作笔记（默认关）' }
      ]) {
        const lbl = element('label', 'check-item');
        const box = element('input');
        box.type = 'checkbox';
        box.checked = Boolean(page[item.key]);
        box.addEventListener('change', () => {
          invalidateHandoff();
          page[item.key] = box.checked;
          renderWorkspace();
        });
        lbl.append(box, element('span', undefined, item.label));
        grid.append(lbl);
      }
      optField.append(grid, element('div', 'field-hint',
        '仅包含双方均订阅且已知的有效约定。目标尚未接收的约定需逐项核对。独立会话不带出组内约定。'));
      body.append(optField);

      function invalidateHandoff() {
        page.scopeSelection = undefined;
        state.draftDirty = true;
        page.preview = null;
        collabMain.querySelector('#handoff-preview')?.remove();
        genBtn.disabled = false;
        page.loadingRequest = null;
      }

      const genBtn = element('button', 'primary-button full', '生成受限接续预览');
      genBtn.id = 'btn-gen-handoff';
      genBtn.type = 'button';
      async function requestPreview(type, payload, options) {
        const request = {};
        page.loadingRequest = request;
        const previousScope = payload.taskRequiredSeqs && page.preview?.scopePage;
        page.preview = null;
        collabMain.querySelector('#handoff-preview')?.remove();
        genBtn.disabled = true;
        const res = await sendCollab(type, payload, options);
        if (state.stack.at(-1)?.page !== page || page.loadingRequest !== request) return;
        page.loadingRequest = null;
        genBtn.disabled = false;
        if (!res.ok) {
          if (retryScope(page, previousScope, res.error)) return;
          setNotice('error', '生成接续预览失败', res.error?.message || '');
          return;
        }
        if (page.scopeRevision !== res.stateRevision) page.scopeSelection = undefined;
        page.scopeRevision = res.stateRevision;
        state.stateRevision = res.stateRevision;
        page.preview = res.data;
        renderWorkspace();
      }
      const generate = scope => requestPreview('collab.handoffPreview', {
        ...scope,
        sourceSessionId: src.id,
        targetMode: page.targetMode,
        ...(page.targetMode === 'existing' && page.targetSessionId ? { targetSessionId: page.targetSessionId } : {}),
        targetAgent: page.targetAgent || AGENTS[0],
        ...(page.targetMode === 'new' ? { targetName: page.targetName, targetRole: page.targetRole } : {}),
        includeRole: page.includeRole,
        includeBlockers: page.includeBlockers,
        includeAgreements: page.includeAgreements,
        includeWorkNote: page.includeWorkNote
      }, scope.beforeSeq || scope.taskRequiredSeqs ? { expectedStateRevision: page.scopeRevision } : undefined);
      genBtn.addEventListener('click', () => generate({}));
      body.append(genBtn, element('div', 'field-hint', '预览不会自动启动外部工具，取消后原会话与审批状态保持不变。'));
      card.append(body);
      collabMain.append(card);

      if (page.preview) {
        const pv = page.preview;
        if (pv.scopePage) return renderScopePicker(page, generate);
        const pSec = section('受限接续预览 · 目标 ' + pv.targetName + ' (' + pv.targetAgent + ')',
          pv.status === 'ready' ? pv.byteLength + ' B' : '超出预算');
        pSec.id = 'handoff-preview';
        const pBody = element('div', 'card-body');
        pBody.append(element('div', 'field-hint', '目标职责：' + pv.targetRole + ' · 指纹 ' + pv.digest.slice(0, 16)));
        renderContextBudget(pBody, pv);
        if (pv.status === 'ready') pBody.append(element('pre', 'pre-box', pv.text));
        const btnRow = element('div', 'btn-row');
        const execBtn = element('button', 'primary-button', page.targetMode === 'new' ? '创建独立目标并复制' : '确认接续并复制');
        execBtn.id = 'btn-exec-handoff';
        execBtn.type = 'button';
        const selected = pv.selectedSeqs ??= new Set();
        if (pv.reviewableRevisions?.length) {
          const choices = element('div', 'field');
          choices.append(
            element('div', 'field-label', '目标尚未接收的约定'),
            element('div', 'field-hint', '请对照共享记忆逐项核对。每次最多选 100 条，仅用于本次接续，不记为已接收，也不会授予读取许可。')
          );
          const review = element('button', 'secondary-button', '确认所选并更新预览');
          review.id = 'btn-review-handoff';
          review.type = 'button';
          function updateButtons() {
            review.disabled = selected.size === 0 || selected.size > 100;
            execBtn.disabled = selected.size !== 0 || pv.status !== 'ready';
          }
          for (const item of pv.reviewableRevisions) {
            const label = element('label', 'check-item');
            const check = element('input');
            check.type = 'checkbox';
            check.id = 'handoff-review-' + item.seq;
            check.checked = selected.has(item.seq);
            check.addEventListener('change', () => {
              if (check.checked) selected.add(item.seq);
              else selected.delete(item.seq);
              updateButtons();
            });
            label.append(check, element('span', undefined, 'v' + item.seq + ' · ' + topicLabel(item.topic) +
              (item.risk === 'critical' ? ' · 关键约定' : ' · 普通约定') +
              (item.requiresSeqs?.length ? ' · 前置 ' + prerequisiteLabel(item) : '')));
            choices.append(label);
          }
          review.addEventListener('click', () => {
            if (review.disabled || page.preview !== pv || state.stack.at(-1)?.page !== page) return;
            return requestPreview('collab.reviewHandoff', {
              previewId: pv.previewId, seqs: Array.from(selected)
            }, { expectedStateRevision: pv.stateRevision });
          });
          updateButtons();
          choices.append(review);
          pBody.append(choices);
        }
        if (pv.status !== 'ready') {
          execBtn.disabled = true;
          if (page.targetMode === 'existing' && page.includeAgreements) {
            pBody.append(scopeButton('重新选择修订范围', () => generate({ beforeSeq: Number.MAX_SAFE_INTEGER })));
          }
          pBody.append(element('div', 'banner warn', '接续内容超出预算，请减少移交内容后重新生成预览。'));
        }
        pv.execReqId ??= nextRequestId('hnd');
        execBtn.addEventListener('click', async () => {
          if (execBtn.disabled || selected.size || page.preview !== pv || state.stack.at(-1)?.page !== page) return;
          execBtn.disabled = true;
          const res = await sendCollab('collab.executeHandoff', {
            previewId: pv.previewId
          }, { requestId: pv.execReqId });
          if (page.preview !== pv || state.stack.at(-1)?.page !== page) return;
          execBtn.disabled = false;
          if (!res.ok) {
            if (res.error?.code === 'PREVIEW_STALE') {
              page.preview = null;
              setNotice('warn', '接续预览已失效', res.error.message);
              renderWorkspace();
            } else {
              setNotice('error', '接续执行失败', res.error?.message || '');
            }
            return;
          }
          state.stateRevision = res.stateRevision;
          state.draftDirty = false;
          state.stack = [];
          setNotice('ok', res.data.createdNewSession ? '已创建独立目标会话并复制接续包' : '已复制跨工具接续包', res.data.targetName + ' (' + res.data.targetAgent + ')');
          await refreshCollaboration();
        });
        const cancelBtn = element('button', 'secondary-button', '取消');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => popPage());
        btnRow.append(execBtn, cancelBtn);
        pBody.append(btnRow);
        pSec.append(pBody);
        collabMain.append(pSec);
      }
    }
`;
