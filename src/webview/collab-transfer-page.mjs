import { localizedScript } from './localized-script.mjs';

export const collabTransferPageScript = localizedScript(t => `
    const memoryTransferRequests = new WeakMap();

    function dismissMemoryTransfer(page) {
      const preview = memoryTransferRequests.get(page);
      if (!preview) return;
      memoryTransferRequests.delete(page);
      if (preview.viewId === currentViewId) {
        return sendCollab('collab.cancelMemoryTransfer', { previewRequestId: preview.requestId });
      }
    }

    function renderMemoryTransferPage(page, focusHeading) {
      const { groupId, version } = page;
      const rootId = state.context.selectedRootId;
      const viewId = currentViewId;
      const panel = element('div', 'content');
      collabMain.append(pageHeader(${t('项目记忆导入导出', 'Import and export project memory')}, focusHeading), panel);

      function inScope() {
        return panel.isConnected && state.stack.at(-1)?.page === page && state.tab === 'memory' && !state.switching &&
          currentViewId === viewId && state.context.status === 'ready' && state.context.selectedRootId === rootId &&
          state.activeGroupId === groupId && page.groupId === groupId && state.activeGroup?.group.id === groupId;
      }

      function refreshList() {
        if (!inScope()) return;
        discardRevisionHistory();
        renderWorkspace();
        void refreshCollaboration({ groupId });
      }

      function expired(message = ${t('协作数据已变化，预览已失效。请刷新后重新核对。', 'Data changed and the preview expired. Refresh and check again.')}) {
        void dismissMemoryTransfer(page);
        const box = element('div', 'banner warn', message);
        box.setAttribute('role', 'alert');
        if (inScope()) box.append(revisionButton('btn-refresh-memory-transfer', ${t('刷新并返回', 'Refresh and return')}, refreshList));
        panel.replaceChildren(box);
        box.tabIndex = -1;
        box.focus();
      }

      function current() {
        if (inScope() && version === state.stateRevision && version === page.version) return true;
        if (panel.isConnected) expired();
        return false;
      }

      function choose(message, error = false) {
        const scope = section(${t('当前协作组', 'Current group')}, state.activeGroup.group.name);
        const body = element('div', 'card-body');
        body.append(
          element('div', 'row-title', ${t('仅包含当前有效约定及其前置，最多 100 条。', 'Includes up to 100 active agreements and their prerequisites.')}),
          element('div', 'field-hint', ${t('不包含私有笔记、会话绑定、许可和回执。请在确认前逐条核对正文。', 'Excludes private notes, pairings, permissions and receipts. Review each item before confirming.')}),
          element('div', undefined, ${t('导入仅支持有效的 Extensor JSON 文件，最大 512 KiB。业务键冲突时整批停止，不覆盖已有约定。', 'Import valid Extensor JSON files up to 512 KiB. A business key conflict stops the entire import and keeps existing agreements intact.')}),
          revisionButton('btn-preview-memory-import', ${t('选择文件并预览导入', 'Select file and preview import')}, () => request('import')),
          element('div', undefined, ${t('导出确认后请选择新的 .json 文件名，不覆盖已有文件。', 'Choose a new .json filename after confirming export. Existing files are never overwritten.')}),
          revisionButton('btn-preview-memory-export', ${t('预览导出', 'Preview export')}, () => request('export'))
        );
        scope.append(body);
        panel.replaceChildren(scope);
        if (message) {
          const note = element('div', error ? 'banner error' : 'banner', message);
          note.setAttribute('role', error ? 'alert' : 'status');
          panel.append(note);
          note.tabIndex = -1;
          note.focus();
        }
      }

      function cancelButton() {
        return revisionButton('btn-cancel-memory-transfer', ${t('取消预览', 'Cancel preview')}, async () => {
          if (!current()) return;
          const waiting = element('div', 'banner', ${t('正在取消预览…', 'Canceling preview…')});
          waiting.setAttribute('role', 'status');
          waiting.tabIndex = -1;
          panel.replaceChildren(waiting);
          waiting.focus();
          const res = await dismissMemoryTransfer(page);
          if (!waiting.isConnected || !current()) return;
          if (!res?.ok) return expired(${t('无法确认预览已取消，请刷新后重新核对。', 'Cancellation could not be confirmed. Refresh and check again.')});
          choose(${t('已取消预览。', 'Preview canceled.')});
        });
      }

      function review(direction, transfer) {
        const { document: doc, conflicts, invalid, previewId } = transfer || {};
        const items = doc?.items;
        const text = value => typeof value === 'string' && value.trim();
        if (doc?.format !== 'extensor-memory-v1' || !Array.isArray(items) || items.length > 100 ||
            !Array.from(items).every(item => text(item?.subject) && text(item.title) && text(item.body) &&
              TOPICS.some(topic => topic.id === item.topic) && ['normal', 'critical'].includes(item.risk) &&
              Array.isArray(item.requires) && item.requires.every(text)) ||
            !Array.isArray(conflicts) || !conflicts.every(text)) {
          void dismissMemoryTransfer(page);
          return choose(${t('预览格式无效，请重新选择。', 'Invalid preview format. Select again.')}, true);
        }

        const action = direction === 'import' ? ${t('导入', 'Import')} : ${t('导出', 'Export')};
        const itemCount = countWithUnit(items.length, ${t(' 条', ' item')});
        const list = section(action + ${t('预览 · ', ' preview · ')} + itemCount, state.activeGroup.group.name);
        list.setAttribute('aria-label', action + ${t('预览，共 ', ' preview · ')} + itemCount);
        list.tabIndex = -1;
        const blocked = invalid !== undefined || conflicts.length || !items.length ||
          typeof previewId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(previewId);
        if (blocked) {
          const warning = element('div', 'banner warn');
          warning.setAttribute('role', 'alert');
          if (invalid !== undefined) {
            warning.append(element('div', undefined, text(invalid) ? invalid : ${t('文档无效，无法', 'Invalid document. Cannot ')} + action + ${t('。', '.')}));
          }
          if (conflicts.length) {
            warning.append(element('div', 'banner-title', ${t('以下业务键冲突，不会覆盖已有约定。请刷新核对后再导入。', 'These business keys conflict. Existing agreements will be kept. Refresh and check before importing.')}));
            for (const key of conflicts) warning.append(element('div', 'timeline-source', key));
          }
          if (!conflicts.length && invalid === undefined) {
            warning.append(element('div', undefined, items.length ? ${t('预览已失效，请刷新后重新预览。', 'Preview expired. Refresh and preview again.')} : ${t('没有可', 'No valid agreements available for ')} + action + ${t('的有效约定。', '.')}));
          }
          list.append(warning);
        }
        for (const item of items) {
          const row = element('article', 'static-row');
          const head = element('div', 'row-head');
          const critical = item.risk === 'critical';
          head.append(element('div', 'row-title', item.title),
            element('span', critical ? 'tag critical' : 'tag', critical ? ${t('关键变更', 'Critical change')} : ${t('普通更新', 'Regular update')}));
          row.append(head, element('div', 'row-sub timeline-source', topicLabel(item.topic) + ${t(' · 业务键 ', ' · Business key ')} + item.subject),
            element('div', 'row-sub timeline-source', ${t('前置业务键 ', 'Prerequisite keys ')} + (item.requires.join(${t('、', ', ')}) || ${t('无', 'None')})),
            element('pre', 'pre-box', item.body));
          list.append(row);
        }
        const buttons = element('div', 'btn-row');
        buttons.append(cancelButton());
        if (blocked) {
          buttons.append(revisionButton('btn-refresh-memory-transfer', ${t('刷新并返回', 'Refresh and return')}, refreshList));
        } else {
          if (direction === 'export') list.append(element('div', 'card-body field-hint', ${t('请选择新的 .json 文件名，不覆盖已有文件。', 'Choose a new .json filename. Existing files are never overwritten.')}));
          buttons.append(revisionButton('btn-confirm-memory-transfer', ${t('确认', 'Confirm ')} + action + ${t(' ', ' · ')} + itemCount,
            () => request(direction, previewId), 'primary-button'));
        }
        panel.replaceChildren(list, buttons);
        list.focus();
      }

      async function request(direction, previewId) {
        if (!current()) return;
        const requestId = nextRequestId('memory');
        if (!previewId) memoryTransferRequests.set(page, { viewId, requestId });
        const preview = memoryTransferRequests.get(page);
        if (!preview) return;
        const action = direction === 'import' ? ${t('导入', 'Import')} : ${t('导出', 'Export')};
        const pending = element('div', 'banner', previewId ? ${t('正在', 'Running ')} + action + '…' : ${t('正在准备', 'Preparing ')} + action + ${t('预览…', ' preview…')});
        pending.setAttribute('role', 'status');
        if (!previewId) pending.append(cancelButton());
        panel.replaceChildren(pending);
        const res = await sendCollab(previewId ? 'collab.confirmMemoryTransfer' : 'collab.previewMemoryTransfer',
          { groupId, direction, ...(previewId && { previewId }) }, { requestId, expectedStateRevision: version });
        if (!pending.isConnected || memoryTransferRequests.get(page) !== preview || !current()) return;
        if (previewId || !res.ok || res.data?.cancelled === true) memoryTransferRequests.delete(page);
        if (!res.ok) {
          if (['CONFLICT', 'REVISION_CONFLICT', 'PREVIEW_STALE'].includes(res.error?.code)) return expired();
          if (res.error?.outcome === 'unknown') return expired(${t('操作结果未知，请刷新并核对后再重试。', 'Outcome unknown. Refresh and verify before retrying.')});
          return choose(res.error?.message || action + ${t('失败，请重试。', ' failed. Try again.')}, true);
        }
        const imported = previewId && direction === 'import' && res.data?.cancelled !== true;
        if (res.stateRevision !== (imported ? version + 1 : version)) return expired();
        if (res.data?.cancelled === true) return choose(${t('已取消', 'Canceled ')} + action + ${t('。', '.')});
        if (!previewId) return review(direction, res.data?.transfer);
        const count = res.data?.transferred;
        if (!Number.isSafeInteger(count) || count < 1 || count > 100) return expired();
        setNotice('ok', ${t('已', 'Completed · ')} + action + ${t(' ', ' · ')} + countWithUnit(count, ${t(' 条约定', ' agreement')}));
        if (imported) {
          state.stateRevision = res.stateRevision;
          refreshList();
        } else {
          popPage();
        }
      }

      if (current()) choose();
    }
`);

export const COLLAB_TRANSFER_PAGE_SCRIPT = /* @__PURE__ */ collabTransferPageScript();
