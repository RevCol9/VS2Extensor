export const COLLAB_TRANSFER_PAGE_SCRIPT = `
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
      collabMain.append(pageHeader('项目记忆导入导出', focusHeading), panel);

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

      function expired(message = '协作数据已变化，预览已失效。请刷新后重新核对。') {
        void dismissMemoryTransfer(page);
        const box = element('div', 'banner warn', message);
        box.setAttribute('role', 'alert');
        if (inScope()) box.append(revisionButton('btn-refresh-memory-transfer', '刷新并返回', refreshList));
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
        const scope = section('当前协作组', state.activeGroup.group.name);
        const body = element('div', 'card-body');
        body.append(
          element('div', 'row-title', '仅包含当前有效约定及其前置，最多 100 条。'),
          element('div', 'field-hint', '不包含私有笔记、会话绑定、许可和回执。请在确认前逐条核对正文。'),
          element('div', undefined, '导入仅支持有效的 Extensor JSON 文件，最大 512 KiB。业务键冲突时整批停止，不覆盖已有约定。'),
          revisionButton('btn-preview-memory-import', '选择文件并预览导入', () => request('import')),
          element('div', undefined, '导出确认后请选择新的 .json 文件名，不覆盖已有文件。'),
          revisionButton('btn-preview-memory-export', '预览导出', () => request('export'))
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
        return revisionButton('btn-cancel-memory-transfer', '取消预览', async () => {
          if (!current()) return;
          const waiting = element('div', 'banner', '正在取消预览…');
          waiting.setAttribute('role', 'status');
          waiting.tabIndex = -1;
          panel.replaceChildren(waiting);
          waiting.focus();
          const res = await dismissMemoryTransfer(page);
          if (!waiting.isConnected || !current()) return;
          if (!res?.ok) return expired('无法确认预览已取消，请刷新后重新核对。');
          choose('已取消预览。');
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
          return choose('预览格式无效，请重新选择。', true);
        }

        const action = direction === 'import' ? '导入' : '导出';
        const list = section(action + '预览 · ' + items.length + ' 条', state.activeGroup.group.name);
        list.setAttribute('aria-label', action + '预览，共 ' + items.length + ' 条');
        list.tabIndex = -1;
        const blocked = invalid !== undefined || conflicts.length || !items.length ||
          typeof previewId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(previewId);
        if (blocked) {
          const warning = element('div', 'banner warn');
          warning.setAttribute('role', 'alert');
          if (invalid !== undefined) {
            warning.append(element('div', undefined, text(invalid) ? invalid : '文档无效，无法' + action + '。'));
          }
          if (conflicts.length) {
            warning.append(element('div', 'banner-title', '以下业务键冲突，不会覆盖已有约定。请刷新核对后再导入。'));
            for (const key of conflicts) warning.append(element('div', 'timeline-source', key));
          }
          if (!conflicts.length && invalid === undefined) {
            warning.append(element('div', undefined, items.length ? '预览已失效，请刷新后重新预览。' : '没有可' + action + '的有效约定。'));
          }
          list.append(warning);
        }
        for (const item of items) {
          const row = element('article', 'static-row');
          const head = element('div', 'row-head');
          const critical = item.risk === 'critical';
          head.append(element('div', 'row-title', item.title),
            element('span', critical ? 'tag critical' : 'tag', critical ? '关键变更' : '普通更新'));
          row.append(head, element('div', 'row-sub timeline-source', topicLabel(item.topic) + ' · 业务键 ' + item.subject),
            element('div', 'row-sub timeline-source', '前置业务键 ' + (item.requires.join('、') || '无')),
            element('pre', 'pre-box', item.body));
          list.append(row);
        }
        const buttons = element('div', 'btn-row');
        buttons.append(cancelButton());
        if (blocked) {
          buttons.append(revisionButton('btn-refresh-memory-transfer', '刷新并返回', refreshList));
        } else {
          if (direction === 'export') list.append(element('div', 'card-body field-hint', '请选择新的 .json 文件名，不覆盖已有文件。'));
          buttons.append(revisionButton('btn-confirm-memory-transfer', '确认' + action + ' ' + items.length + ' 条',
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
        const action = direction === 'import' ? '导入' : '导出';
        const pending = element('div', 'banner', previewId ? '正在' + action + '…' : '正在准备' + action + '预览…');
        pending.setAttribute('role', 'status');
        if (!previewId) pending.append(cancelButton());
        panel.replaceChildren(pending);
        const res = await sendCollab(previewId ? 'collab.confirmMemoryTransfer' : 'collab.previewMemoryTransfer',
          { groupId, direction, ...(previewId && { previewId }) }, { requestId, expectedStateRevision: version });
        if (!pending.isConnected || memoryTransferRequests.get(page) !== preview || !current()) return;
        if (previewId || !res.ok || res.data?.cancelled === true) memoryTransferRequests.delete(page);
        if (!res.ok) {
          if (['CONFLICT', 'REVISION_CONFLICT', 'PREVIEW_STALE'].includes(res.error?.code)) return expired();
          if (res.error?.outcome === 'unknown') return expired('操作结果未知，请刷新并核对后再重试。');
          return choose(res.error?.message || action + '失败，请重试。', true);
        }
        const imported = previewId && direction === 'import' && res.data?.cancelled !== true;
        if (res.stateRevision !== (imported ? version + 1 : version)) return expired();
        if (res.data?.cancelled === true) return choose('已取消' + action + '。');
        if (!previewId) return review(direction, res.data?.transfer);
        const count = res.data?.transferred;
        if (!Number.isSafeInteger(count) || count < 1 || count > 100) return expired();
        setNotice('ok', '已' + action + ' ' + count + ' 条约定');
        if (imported) {
          state.stateRevision = res.stateRevision;
          refreshList();
        } else {
          popPage();
        }
      }

      if (current()) choose();
    }
`;
