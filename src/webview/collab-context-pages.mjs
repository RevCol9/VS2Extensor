import { localizedScript } from './localized-script.mjs';

export const collabContextPagesScript = localizedScript(t => `
    const handoffNameLimit = 36;

    function renderSessionContextCard(page, session, membership) {
      const ctxState = page.contextState || { epoch: 0, needsRestore: false, openBlockers: [] };
      const openBlockers = (ctxState.openBlockers || []).filter(item => item.status === 'open');
      const noteText = ctxState.needsRestore
        ? ${t('代次 #', 'Generation #')} + ctxState.epoch + ${t(' · 待恢复', ' · Restore pending')}
        : ${t('代次 #', 'Generation #')} + ctxState.epoch;
      const sec = section(${t('上下文与压缩恢复', 'Context and compaction recovery')}, noteText);
      const body = element('div', 'card-body');

      const statusRow = element('div', 'btn-row');
      statusRow.append(
        element('span', 'tag' + (ctxState.needsRestore ? ' critical' : ' ok'), ctxState.needsRestore ? ${t('检测到新代次 · 待恢复', 'New generation · Restore pending')} : ${t('当前代次 #', 'Current generation #')} + ctxState.epoch),
        element('span', 'tag', ${t('当前仅支持手动恢复', 'Manual recovery only')})
      );
      if (ctxState.latestRestore) {
        const lr = ctxState.latestRestore;
        const stLabel = lr.status === 'confirmed' ? ${t('已确认恢复', 'Restore confirmed')} : lr.status === 'handed_off' ? ${t('已交接待确认', 'Handed off · Awaiting confirmation')} : ${t('已生成待核实', 'Generated · Needs verification')};
        statusRow.append(element('span', 'tag', ${t('最近: #', 'Latest · #')} + lr.epoch + ' ' + stLabel));
      }
      body.append(statusRow);
      if (ctxState.needsRestore && ctxState.missingCheckpoint) {
        const saved = ctxState.lastSavedAtMs == null ? ${t('未知', 'Unknown')} : new Date(ctxState.lastSavedAtMs).toLocaleString();
        body.append(element('div', 'field-hint', ${t('未记录本次压缩前保存。最近本地保存时间 ', 'No save recorded before this compaction. Last local save at ')} + saved + ${t('。恢复前请核对任务进度。', '. Check your progress before restoring.')}));
      }

      const blockerTitle = element('div', 'field-label', ${t('未关闭阻塞清单（', 'Open blockers (')} + openBlockers.length + ${t('/12）', '/12)')});
      body.append(blockerTitle);
      body.append(element('div', 'field-hint', ${t('连续 3 代未更新的阻塞项会自动移出清单。长期事项请另存到工作笔记。', 'Blockers drop off the list after 3 generations without an update. Save long-term items in your work notes.')}));
      if (openBlockers.length === 0) {
        body.append(element('div', 'field-hint', ${t('暂无未关闭阻塞。', 'No open blockers.')}));
      } else {
        const bList = element('div', 'row-list');
        for (const item of openBlockers) {
          const row = element('div', 'static-row');
          const head = element('div', 'row-head');
          head.append(element('span', 'row-title', item.text));
          const closeBtn = element('button', 'link-button', ${t('关闭', 'Close')});
          closeBtn.type = 'button';
          closeBtn.setAttribute('aria-label', ${t('关闭阻塞项：', 'Close blocker · ')} + item.text);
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
              setNotice('error', ${t('更新阻塞清单失败', 'Could not update blockers')}, res.error?.message || '');
              return;
            }
            page.revision = state.stateRevision = res.stateRevision;
            ctxState.openBlockers = nextBlockers;
            page.contextState = ctxState;
            setNotice('ok', ${t('已关闭阻塞项', 'Blocker closed')}, item.text);
            renderWorkspace();
          }));
          head.append(closeBtn);
          row.append(head, element('div', 'field-hint', ${t('创建于代次 #', 'Created in generation #')} + item.createdEpoch));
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
      blockerInput.placeholder = ${t('记录待确认的阻塞项…', 'Add a blocker…')};
      blockerInput.setAttribute('aria-label', ${t('新增未关闭阻塞', 'New open blocker')});
      const addBlockerBtn = element('button', 'secondary-button', ${t('添加', 'Add')});
      addBlockerBtn.id = 'btn-add-blocker';
      addBlockerBtn.type = 'button';
      addBlockerBtn.addEventListener('click', async () => {
        if (state.draftDirty) return requestNavigation(() => addBlockerBtn.click());
        const textVal = blockerInput.value.trim();
        if (!textVal) return;
        const currentList = (ctxState.openBlockers || []).filter(entry => entry.status === 'open');
        if (currentList.length >= 12) {
          setNotice('warn', ${t('阻塞清单已达上限', 'Blocker limit reached')}, ${t('最多保留 12 条未关闭阻塞，请先关闭已解决项。', 'You can keep up to 12 blockers open. Close resolved items first.')});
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
          setNotice('error', ${t('保存阻塞失败', 'Could not save blocker')}, res.error?.message || '');
          return;
        }
        page.revision = state.stateRevision = res.stateRevision;
        ctxState.openBlockers = nextBlockers;
        page.contextState = ctxState;
        if (page.blockerDraft?.trim() === textVal) delete page.blockerDraft;
        setNotice('ok', ${t('已登记未关闭阻塞', 'Blocker added')}, textVal);
        renderWorkspace();
      });
      addRow.append(blockerInput, addBlockerBtn);
      body.append(addRow);

      const actionRow = element('div', 'btn-row');
      const restoreBtn = element('button', 'primary-button', ${t('手动恢复预览', 'Manual restore preview')});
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

      const handoffBtn = element('button', 'secondary-button', ${t('跨工具接续', 'Continue in another tool')});
      const suggestedName = session.name + ${t(' (接续)', ' (continuation)')};
      handoffBtn.id = 'btn-open-handoff';
      handoffBtn.type = 'button';
      handoffBtn.addEventListener('click', () => pushPage({
        kind: 'handoffTool',
        sourceSession: session,
        membership,
        targetMode: 'new',
        targetSessionId: '',
        targetAgent: AGENTS.find(a => a !== session.agent) || AGENTS[0],
        targetName: suggestedName.length <= handoffNameLimit ? suggestedName : session.name,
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
      const picker = section(${t('选择本次核对范围', 'Select revisions to review')});
      picker.id = 'handoff-preview';
      const panel = element('div', 'card-body');
      const selected = page.scopeSelection ??= new Set();
      const { items, nextCursor } = page.preview.scopePage;
      panel.append(element('div', 'field-hint',
        ${t('历史较长，请选择本次任务相关的修订。自动检查已知前置，合计最多 100 项。其他历史和失效提醒不会纳入。', 'For a long history, choose revisions relevant to this task. Extensor checks known prerequisites automatically, up to 100 items in total. Unselected history and its invalidation warnings are excluded.')}));
      const action = element('button', 'primary-button full');
      action.id = 'btn-scope-preview';
      action.type = 'button';
      function update() {
        action.textContent = ${t('核对所选范围（', 'Review selection (')} + selected.size + ${t(' 项）', ')')};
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
            return setNotice('warn', ${t('最多选 100 项', 'Select up to 100 items')}, ${t('请按任务分步核对。', 'Review smaller sets by task.')});
          }
          if (box.checked) selected.add(item.seq);
          else selected.delete(item.seq);
          update();
        });
        label.append(box, element('span', undefined, 'v' + item.seq + ' · ' + topicLabel(item.topic) +
          ' · ' + revisionStatusLabel(item.status) + (item.risk === 'critical' ? ${t(' · 关键', ' · Critical')} : '')));
        panel.append(label);
      }
      const buttons = element('div', 'btn-row');
      if (nextCursor) buttons.append(scopeButton(${t('更早的修订', 'Earlier revisions')}, () => request({ beforeSeq: nextCursor })));
      buttons.append(scopeButton(${t('回到最新', 'Latest revisions')}, () => request({ beforeSeq: Number.MAX_SAFE_INTEGER })));
      buttons.append(scopeButton(${t('清空勾选', 'Clear selection')}, () => {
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
      setNotice('warn', ${t('请缩小核对范围', 'Narrow the review')}, ${t('所选修订及其前置合计最多 100 项，请减少勾选后重试。', 'Choose fewer revisions. The selection and its prerequisites cannot exceed 100 items.')});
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
        setNotice('error', ${t('生成恢复预览失败', 'Could not generate restore preview')}, res.error?.message || '');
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
          frame: preview.seqs ? ${t('交接说明与目标', 'Instructions and target')} : ${t('参考框架与标题', 'Reference frame and title')},
          warning: ${t('失效与阻塞提醒', 'Warnings and blockers')}, role: ${t('角色与规则', 'Role and rules')}, task: ${t('任务与未关闭阻塞', 'Task and open blockers')},
          prerequisite: ${t('共享前置（已去重）', 'Shared prerequisites (deduplicated)')}, agreement: ${t('其余约定', 'Other agreements')},
          optional: ${t('可选参考', 'Optional reference')}, omissions: ${t('省略说明', 'Omission notes')}
        };
        const cost = (tokens, bytes) => ${t('约 ', 'About ')} + tokens + ${t(' Token · ', ' tokens · ')} + bytes + ' B';
        const total = overflow ? cost(preview.requiredTokens, preview.requiredBytes)
          : cost(preview.estimatedTokens, preview.byteLength);
        const details = element('details');
        details.open = overflow;
        details.append(element('summary', 'row-title', ${t('上下文预算 · ', 'Context budget · ')} + (overflow ? ${t('必需内容 ', 'Required ')} : '') + total));
        const limits = [];
        if (preview.effectiveTokenBudget !== undefined) limits.push(preview.effectiveTokenBudget + ${t(' Token', ' tokens')});
        if (preview.effectiveByteBudget !== undefined) limits.push(preview.effectiveByteBudget + ' B');
        const method = preview.estimationMethod === 'custom-tokenizer' ? ${t('按分词器估算', 'Tokenizer estimate')} : ${t('按 UTF-8 字节估算', 'UTF-8 byte estimate')};
        details.append(element('div', 'field-hint', method + (limits.length ? ${t(' · 上限 ', ' · Limit ')} + limits.join(' / ') : '')));
        for (const part of preview.breakdown) {
          const row = element('div', 'row-head');
          const required = part.kind !== 'optional' && part.kind !== 'omissions';
          row.append(element('span', undefined, (required ? ${t('必需 · ', 'Required · ')} : '') + names[part.kind]),
            element('span', 'field-hint', cost(part.estimatedTokens, part.byteLength)));
          details.append(row);
        }
        container.append(details);
      }
      if (preview.omissions?.length) {
        const labels = {
          PAUSED: ${t('已暂停接收', 'Receipts paused')}, NOT_AUTHORIZED: ${t('授权不足', 'Insufficient permission')}, APPROVAL_REQUIRED: ${t('尚未确认', 'Unconfirmed')}, NOT_VISIBLE: ${t('不可见', 'Hidden')},
          SUPERSEDED_OR_WITHDRAWN: ${t('已失效或撤回', 'Invalid or withdrawn')}, EVIDENCE_INVALID: ${t('证据失效', 'Evidence expired')},
          MISSING_PREREQUISITE: ${t('前置缺失', 'Missing prerequisite')}, DEPENDENCY_CYCLE: ${t('循环依赖', 'Circular dependency')},
          BUDGET_EXCEEDED: ${t('预算不足', 'Over budget')}, PRIVATE_NOT_SELECTED: ${t('未选择私有笔记', 'Private notes not selected')}
        };
        const reasons = element('details');
        reasons.open = preview.omissions.length <= 3;
        reasons.append(element('summary', 'row-title', ${t('未纳入的原因 · ', 'Reasons for omission (')} + preview.omissions.length + ${t(' 项', ')')}));
        for (const item of preview.omissions) {
          const label = labels[item.reason];
          reasons.append(element('div', 'field-hint', label ? label + ' · ' + item.message : item.message));
        }
        container.append(reasons);
      }
    }

    function renderRestorePreviewPage(page, focusHeading) {
      collabMain.append(pageHeader(${t('手动恢复预览', 'Manual restore preview')} + (page.preview?.sessionName ? ' · ' + page.preview.sessionName : ''), focusHeading));

      const ctrlCard = element('section', 'card');
      const ctrlBody = element('div', 'card-body');
      const budgetField = element('label', 'field');
      budgetField.append(element('span', 'field-label', ${t('恢复预算上限', 'Restore budget')}));
      const budgetSel = element('select', 'select-input');
      budgetSel.id = 'select-restore-budget';
      budgetSel.setAttribute('aria-label', ${t('选择恢复预算上限', 'Select a restore budget')});
      for (const opt of [
        { v: 'default', l: ${t('默认（最多 32 KiB）', 'Default (up to 32 KiB)')} },
        { v: '800', l: ${t('紧凑（800 Token 估算上限）', 'Compact (estimated 800 tokens)')} },
        { v: '500', l: ${t('极简（500 Token 估算上限）', 'Minimal (estimated 500 tokens)')} }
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
      budgetField.append(budgetSel, element('span', 'field-hint', ${t('普通恢复仅重载本会话已知有效约定，不混入待确认项，也不修改未读状态。', 'Restore loads active agreements already known to this session. Pending items stay out and unread status does not change.')}));
      ctrlBody.append(budgetField);
      if (page.requiresRefresh || page.copyRevision !== undefined ||
          page.preview?.warnings?.some(w => w.kind === 'subject_pending_update')) {
        const retry = element('button', 'secondary-button', ${t('重新生成恢复预览', 'Regenerate restore preview')});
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
        collabMain.append(element('div', 'loading', ${t('正在按当前快照生成恢复计划...', 'Building a restore plan from the current snapshot…')}));
        return;
      }

      const pv = page.preview;
      if (pv.scopePage) return renderScopePicker(page, scope => loadRestorePreview(page, scope));
      if (page.restoreScope?.taskRequiredSeqs || pv.status === 'CONTEXT_REQUIRED_OVERFLOW') {
        ctrlBody.append(scopeButton(${t('重新选择修订范围', 'Change review scope')}, () => loadRestorePreview(page, { beforeSeq: Number.MAX_SAFE_INTEGER })));
      }
      const metaCard = element('section', 'card');
      const metaBody = element('div', 'card-body');
      const tags = element('div', 'btn-row');
      tags.append(
        element('span', 'tag', ${t('代次 #', 'Generation #')} + pv.epoch),
        element('span', 'tag', ${t('必要包 ', 'Required ')} + pv.requiredBytes + ' B / ~' + pv.requiredTokens + ${t(' Token', ' tokens')}),
        element('span', 'tag', pv.estimationMethod === 'custom-tokenizer' ? ${t('精确分词', 'Exact token count')} : ${t('UTF-8 估算', 'UTF-8 estimate')}),
        element('span', 'tag', ${t('耗时 ', 'Time ')} + pv.assemblyDurationMs + ' ms')
      );
      if (pv.redactions > 0) {
        tags.append(element('span', 'tag critical', ${t('已脱敏 ', 'Credentials redacted · ')} + pv.redactions + ${t(' 处凭证', '')}));
      }
      metaBody.append(tags);
      renderContextBudget(metaBody, pv);
      metaBody.append(element('div', 'field-hint', ${t('摘要指纹：', 'Digest · ')} + pv.digest.slice(0, 16) + ${t(' · 状态版本 r', ' · State r')} + pv.stateRevision));
      metaCard.append(metaBody);
      collabMain.append(metaCard);

      if (pv.warnings && pv.warnings.length > 0) {
        const wBox = element('div', 'banner warn');
        wBox.append(element('div', 'banner-title', ${t('关键失效与阻塞提醒', 'Important warnings and blockers')}));
        for (const w of pv.warnings) {
          wBox.append(element('div', undefined, '• ' + w.message));
        }
        collabMain.append(wBox);
      }

      if (pv.status === 'CONTEXT_REQUIRED_OVERFLOW') {
        const ovBox = element('div', 'banner error');
        ovBox.append(
          element('div', 'banner-title', ${t('必要恢复包超出当前预算上限（已拒绝自动交接）', 'Required restore content exceeds the budget. Handoff blocked.')}),
          element('div', undefined, ${t('必要内容约 ', 'Required content is about ')} + pv.requiredTokens + ${t(' Token（', ' tokens (')} + pv.requiredBytes + ${t(' B），超过所选上限 ', ' B), above the selected limit of ')} + (pv.effectiveTokenBudget && pv.requiredTokens > pv.effectiveTokenBudget ? pv.effectiveTokenBudget + ' Token' : pv.effectiveByteBudget + ' B') + ${t('。请调整预算或缩小修订范围，系统不会切断半条约定。', '. Adjust the budget or narrow the review. Each agreement stays intact.')})
        );
        collabMain.append(ovBox);
      } else {
        const textSec = section(${t('受控恢复正文', 'Restore content')}, pv.byteLength + ${t(' B · ', ' B · Agreements ')} + pv.includedSeqs.length + ${t(' 条约定', '')});
        const textBody = element('div', 'card-body');
        textBody.append(element('pre', 'pre-box', pv.text));

        const actions = element('div', 'btn-row');
        const copyBtn = element('button', 'primary-button', ${t('复制恢复正文', 'Copy restore content')});
        copyBtn.id = 'btn-copy-restore';
        copyBtn.type = 'button';
        const confirmBtn = element('button', 'secondary-button', ${t('确认本代已恢复', 'Confirm restored for this generation')});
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
              const reason = res.error.outcome === 'unknown' ? ${t('交接记录保存结果未知', 'Handoff record status unknown')} : ${t('交接记录未保存', 'Handoff record not saved')};
              setNotice('warn', ${t('正文已复制，', 'Copied. ')} + reason, ${t('请先重新生成预览，核对内容后再使用剪贴板中的正文。', 'Regenerate and check the preview before using the clipboard content.')});
              renderWorkspace();
            } else if (res.error?.code === 'PREVIEW_STALE') {
              setNotice('warn', ${t('恢复预览已过期', 'Restore preview expired')}, res.error.message);
              void loadRestorePreview(page);
            } else {
              setNotice('error', ${t('复制恢复正文失败', 'Could not copy restore content')}, res.error?.message || '');
            }
            return;
          }
          page.copyRevision = res.stateRevision;
          state.stateRevision = res.stateRevision;
          setNotice('ok', ${t('已复制恢复正文', 'Restore content copied')}, ${t('请粘贴给目标会话后，独立点击「确认本代已恢复」。', 'Paste it into the target session. Once restored, choose Confirm restored for this generation separately.')});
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
              setNotice('warn', ${t('会话状态已变化', 'Session changed')}, ${t('请重新生成恢复预览，核对最新内容后再确认。', 'Regenerate the restore preview and check the latest content before confirming.')});
              renderWorkspace();
              return;
            }
            setNotice('error', ${t('确认恢复失败', 'Could not confirm restore')}, res.error?.message || '');
            return;
          }
          state.stateRevision = res.stateRevision;
          setNotice('ok', ${t('已确认代次 #', 'Confirmed generation #')} + pv.epoch + ${t(' 恢复完成', ' restored')}, ${t('历史恢复记录已登记。', 'Restore history updated.')});
          popPage();
        });
        actions.append(copyBtn, confirmBtn);
        textBody.append(actions);
        if (page.copyRevision !== undefined) {
          textBody.append(element('div', 'field-hint', ${t('状态：已复制到剪贴板，等待用户独立确认恢复完成。', 'Copied to the clipboard. Confirm restoration separately.')}));
        }
        textSec.append(textBody);
        collabMain.append(textSec);
      }
    }

    function renderHandoffToolPage(page, focusHeading) {
      const src = page.sourceSession;
      collabMain.append(pageHeader(${t('跨工具接续', 'Continue in another tool')} + (page.preview?.sourceSessionName ? ${t(' · 源自 ', ' · From ')} + page.preview.sourceSessionName : ''), focusHeading));

      const card = element('section', 'card');
      const body = element('div', 'card-body');

      // Step 1: Target first (M05-07.1)
      const modeField = element('label', 'field');
      modeField.append(element('span', 'field-label', ${t('1. 选择接续目标方式', '1. Choose a destination')}));
      const modeSel = element('select', 'select-input');
      modeSel.id = 'select-handoff-mode';
      modeSel.setAttribute('aria-label', ${t('选择接续目标方式', 'Choose a destination')});
      for (const opt of [
        { v: 'new', l: ${t('新建独立目标身份（不继承源授权与回执）', 'New independent session (no inherited permissions or receipts)')} },
        { v: 'existing', l: ${t('交接给已有会话（保留目标原有职责不覆盖）', 'Existing session (keeps its current role)')} }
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
        agentField.append(element('span', 'field-label', ${t('目标 Agent 工具', 'Target agent tool')}));
        const agentSel = element('select', 'select-input');
        agentSel.id = 'select-handoff-agent';
        for (const agent of AGENTS) {
          const opt = element('option', undefined, agent === '其他' ? ${t('其他', 'Other')} : agent);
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
        nameField.append(element('span', 'field-label', ${t('新目标会话名', 'New session name')}));
        const nameInput = element('input', 'text-input');
        nameInput.id = 'input-handoff-name';
        nameInput.maxLength = handoffNameLimit;
        nameInput.value = page.targetName || '';
        nameInput.addEventListener('input', () => { page.targetName = nameInput.value; invalidateHandoff(); });
        nameField.append(nameInput);

        const roleField = element('label', 'field');
        roleField.append(element('span', 'field-label', ${t('新目标职责（必填）', 'New role (required)')}));
        const roleInput = element('input', 'text-input');
        roleInput.id = 'input-handoff-role';
        roleInput.maxLength = 28;
        roleInput.value = page.targetRole || '';
        roleInput.placeholder = ${t('例如，核对接口和测试结果', 'For example, review APIs and test results')};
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
          addCandidate(m.sessionId, m.name, m.agent, ${t('（组内）', ' (group)')});
        }
        for (const s of (state.independentSessions || [])) {
          addCandidate(s.id, s.name, s.agent, ${t('（独立）', ' (independent)')});
        }
        const targetField = element('label', 'field');
        targetField.append(element('span', 'field-label', ${t('选择已有目标会话', 'Select an existing target session')}));
        const missing = page.targetSessionId && !candidates.some(c => c.id === page.targetSessionId);
        if (missing) {
          page.preview = null;
          page.loadingRequest = null;
        }
        if (candidates.length === 0) {
          targetField.append(element('div', 'field-hint', ${t('当前列表没有其他可选会话。', 'No other sessions are available in this list.')}));
        } else {
          if (!page.targetSessionId) {
            page.targetSessionId = candidates[0].id;
            page.targetAgent = candidates[0].agent;
          }
          const tSel = element('select', 'select-input');
          tSel.id = 'select-handoff-existing';
          if (missing) {
            const placeholder = element('option', undefined, ${t('原目标未加载，请继续加载或重新选择', 'Load more sessions or choose another target')});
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
      optField.append(element('span', 'field-label', ${t('2. 勾选移交内容（私有笔记默认不选，禁止复制他人规则）', '2. Choose what to transfer. Private notes are off by default. Never copy another session’s rules.')}));
      const grid = element('div', 'check-grid');
      for (const item of [
        { key: 'includeRole', label: ${t('职责说明', 'Role description')} },
        { key: 'includeBlockers', label: ${t('未关闭阻塞', 'Open blockers')} },
        { key: 'includeAgreements', label: ${t('同组共享约定', 'Shared group agreements')} },
        { key: 'includeWorkNote', label: ${t('源私有工作笔记（默认关）', 'Source session’s private notes (off by default)')} }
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
        ${t('仅包含双方均订阅且已知的有效约定。目标尚未接收的约定需逐项核对。独立会话不带出组内约定。', 'Only active agreements known to both subscribers are included. Check each agreement the target has not received. Independent sessions do not transfer group agreements.')}));
      body.append(optField);

      function invalidateHandoff() {
        page.scopeSelection = undefined;
        state.draftDirty = true;
        page.preview = null;
        collabMain.querySelector('#handoff-preview')?.remove();
        genBtn.disabled = false;
        page.loadingRequest = null;
      }

      const genBtn = element('button', 'primary-button full', ${t('生成受限接续预览', 'Preview selected content')});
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
          setNotice('error', ${t('生成接续预览失败', 'Could not generate continuation preview')}, res.error?.message || '');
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
      body.append(genBtn, element('div', 'field-hint', ${t('预览不会自动启动外部工具，取消后原会话与审批状态保持不变。', 'Previewing does not launch an external tool. Canceling leaves the original session and approvals unchanged.')}));
      card.append(body);
      collabMain.append(card);

      if (page.preview) {
        const pv = page.preview;
        if (pv.scopePage) return renderScopePicker(page, generate);
        const pSec = section(${t('受限接续预览 · 目标 ', 'Continuation preview · Target ')} + pv.targetName + ' (' + pv.targetAgent + ')',
          pv.status === 'ready' ? pv.byteLength + ' B' : ${t('超出预算', 'Over budget')});
        pSec.id = 'handoff-preview';
        const pBody = element('div', 'card-body');
        pBody.append(element('div', 'field-hint', ${t('目标职责：', 'Target role · ')} + pv.targetRole + ${t(' · 指纹 ', ' · Digest ')} + pv.digest.slice(0, 16)));
        renderContextBudget(pBody, pv);
        if (pv.status === 'ready') pBody.append(element('pre', 'pre-box', pv.text));
        const btnRow = element('div', 'btn-row');
        const execBtn = element('button', 'primary-button', page.targetMode === 'new' ? ${t('创建独立目标并复制', 'Create independent target and copy')} : ${t('确认接续并复制', 'Confirm and copy')});
        execBtn.id = 'btn-exec-handoff';
        execBtn.type = 'button';
        const selected = pv.selectedSeqs ??= new Set();
        if (pv.reviewableRevisions?.length) {
          const choices = element('div', 'field');
          choices.append(
            element('div', 'field-label', ${t('目标尚未接收的约定', 'Agreements the target has not received')}),
            element('div', 'field-hint', ${t('请对照共享记忆逐项核对。每次最多选 100 条，仅用于本次接续，不记为已接收，也不会授予读取许可。', 'Check each against shared memory. Select up to 100 for this handoff only. Selecting grants no read permission and records no receipt.')})
          );
          const review = element('button', 'secondary-button', ${t('确认所选并更新预览', 'Confirm selection and refresh preview')});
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
              (item.risk === 'critical' ? ${t(' · 关键约定', ' · Critical agreement')} : ${t(' · 普通约定', ' · Regular agreement')}) +
              (item.requiresSeqs?.length ? ${t(' · 前置 ', ' · Requires ')} + prerequisiteLabel(item) : '')));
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
            pBody.append(scopeButton(${t('重新选择修订范围', 'Change review scope')}, () => generate({ beforeSeq: Number.MAX_SAFE_INTEGER })));
          }
          pBody.append(element('div', 'banner warn', ${t('接续内容超出预算，请减少移交内容后重新生成预览。', 'The handoff exceeds your budget. Transfer fewer items and regenerate the preview.')}));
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
              setNotice('warn', ${t('接续预览已失效', 'Continuation preview expired')}, res.error.message);
              renderWorkspace();
            } else {
              setNotice('error', ${t('接续执行失败', 'Could not continue')}, res.error?.message || '');
            }
            return;
          }
          state.stateRevision = res.stateRevision;
          state.draftDirty = false;
          state.stack = [];
          setNotice('ok', res.data.createdNewSession ? ${t('已创建独立目标会话并复制接续包', 'Independent target created and handoff copied')} : ${t('已复制跨工具接续包', 'Cross-tool handoff copied')}, res.data.targetName + ' (' + res.data.targetAgent + ')');
          await refreshCollaboration();
        });
        const cancelBtn = element('button', 'secondary-button', ${t('取消', 'Cancel')});
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => popPage());
        btnRow.append(execBtn, cancelBtn);
        pBody.append(btnRow);
        pSec.append(pBody);
        collabMain.append(pSec);
      }
    }
`);

export const COLLAB_CONTEXT_PAGES_SCRIPT = /* @__PURE__ */ collabContextPagesScript();
