export const COLLAB_LABELS_SCRIPT = String.raw`
    function revisionLabelDraft(labels) {
      return { category: labels?.category || '', tags: labels?.tags?.join('，') || '', favorite: !!labels?.favorite };
    }

    function revisionLabelValues(draft) {
      const category = draft.category.normalize('NFC').trim();
      const tags = new Map();
      for (const raw of draft.tags.split(/[,，、]/)) {
        const tag = raw.normalize('NFC').trim();
        if (!tag) continue;
        // Preserve the first spelling, matching SQLite NOCASE for ASCII letters.
        const key = tag.replace(/[A-Z]/g, letter => letter.toLowerCase());
        if (!tags.has(key)) tags.set(key, tag);
      }
      const values = [...tags.values()];
      if ([category, ...values].some(value => /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value))) {
        return { error: '请移除分类或标签中的无效字符。' };
      }
      if (category.length > 32) return { error: '分类最多 32 个字符。' };
      if (values.length > 8 || values.some(tag => tag.length > 24)) {
        return { error: '最多 8 个标签，每个标签最多 24 个字符。' };
      }
      return { category, tags: values, favorite: draft.favorite };
    }

    function revisionLabelForm(draft, filter, submit, onChange, disabled = false) {
      const prefix = filter ? 'memory' : 'revision';
      const form = element('form', 'card-body');
      form.id = prefix + '-labels-form';
      const error = element('div', 'hidden');
      error.setAttribute('role', 'alert');
      function bind(input, key) {
        input.id = prefix + '-label-' + key;
        input.disabled = disabled;
        input.autocomplete = 'off';
        const check = key === 'favorite';
        if (check) input.checked = !!draft[key];
        else input.value = draft[key] ?? '';
        input.addEventListener(check ? 'change' : 'input', () => {
          if (!input.isConnected || input.disabled) return;
          draft[key] = check ? input.checked : input.value;
          error.className = 'hidden';
          onChange?.();
        });
      }
      for (const [key, title, hint] of [
        ['category', '分类', '例如：接口约定'],
        ['tags', '标签', '用逗号分隔，例如：回滚，兼容']
      ]) {
        const field = element('label', 'field');
        const input = element('input', 'text-input');
        input.placeholder = hint;
        bind(input, key);
        field.append(element('span', 'field-label', title), input);
        form.append(field);
      }
      const favorite = element('input');
      favorite.type = 'checkbox';
      bind(favorite, 'favorite');
      const toggle = element('label', 'check-item');
      toggle.append(favorite, element('span', undefined, filter ? '仅看收藏' : '收藏此修订'));
      form.append(element('div', 'field-hint', filter
        ? '分类和标签按完整名称匹配，多个标签需全部符合。' : '分类最多 32 个字符，最多 8 个标签，每个最多 24 个字符。'), toggle, error);
      const apply = element('button', 'primary-button full', filter ? '应用筛选' : '保存分类、标签与收藏');
      apply.id = 'btn-' + prefix + '-labels-apply';
      apply.type = 'submit';
      apply.disabled = disabled;
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (apply.disabled || !apply.isConnected) return;
        const labels = revisionLabelValues(draft);
        if (labels.error) {
          error.className = 'banner error';
          error.textContent = labels.error;
          return;
        }
        return submit(labels);
      });
      form.append(apply);
      return form;
    }

    function memoryLabelFilters(updateResults) {
      const root = element('div', 'field');
      const bar = element('div', 'btn-row');
      const panel = element('div', 'section hidden');
      panel.id = 'memory-label-options';
      let expanded = false;
      const toggle = revisionButton('btn-memory-labels', '', () => draw(!expanded), 'link-button');
      toggle.setAttribute('aria-controls', panel.id);
      const reset = revisionButton('btn-reset-memory-labels', '移除筛选', () => apply({}), 'link-button');
      function apply({ category, tags, favorite }) {
        state.revisionLabelFilter = category || tags?.length || favorite ? {
          ...(category && { category }), ...(tags?.length && { tags }), ...(favorite && { favorite: true })
        } : undefined;
        draw(false);
        toggle.focus();
        updateResults();
      }
      function draw(open) {
        expanded = open;
        const labels = state.revisionLabelFilter;
        toggle.textContent = open ? '收起筛选' : labels ? [
          labels.category && '分类 · ' + labels.category, labels.tags && labels.tags.length + ' 个标签',
          labels.favorite && '仅看收藏'
        ].filter(Boolean).join(' · ') : '按分类、标签或收藏筛选';
        toggle.setAttribute('aria-expanded', String(open));
        reset.className = labels ? 'link-button' : 'hidden';
        panel.className = open ? 'section' : 'hidden';
        panel.replaceChildren();
        if (open) panel.append(revisionLabelForm(revisionLabelDraft(labels), true, apply));
      }
      bar.append(toggle, reset);
      root.append(bar, panel);
      draw(false);
      return root;
    }

    function openRevisionLabels(detail, button) {
      if (state.stack.at(-1)?.page !== detail || detail.saving || !detail.revision.body) return;
      const { groupId, seq } = detail.revision;
      detail.confirmAction = null;
      detail.loadingRequest = undefined;
      pushPage({ kind: 'revisionLabels', groupId, seq, version: detail.version }, button);
    }

    function leaveRevisionLabels(page, denied) {
      if (!state.stack.some(entry => entry.page === page)) return;
      const visible = state.stack.at(-1)?.page === page;
      if (denied && visible) state.draftDirty = false;
      discardRevisionHistory(true);
      if (!visible) return;
      setNotice('warn', '分类与标签不可用', '请刷新后重新打开可见修订。');
      renderWorkspace();
      if (!state.stack.length) void refreshCollaboration();
    }

    async function loadRevisionLabels(page) {
      const { groupId, seq, version } = page;
      page.loading = true;
      const res = await sendCollab('collab.getRevisionLabels', { groupId, seq }, { expectedStateRevision: version });
      if (!state.stack.some(entry => entry.page === page) || page.stale) return;
      page.loading = false;
      const labels = res.data?.labels;
      if (!res.ok || groupId !== state.activeGroupId || state.stateRevision !== version || res.stateRevision !== version ||
          typeof labels?.category !== 'string' || !Array.isArray(labels.tags) || labels.tags.some(tag => typeof tag !== 'string') ||
          typeof labels.favorite !== 'boolean') return leaveRevisionLabels(page);
      page.initialDraft = revisionLabelDraft(labels);
      page.draft = { ...page.initialDraft };
      if (state.stack.at(-1)?.page === page) renderWorkspace();
    }

    async function saveRevisionLabels(page, labels) {
      const { groupId, seq, version } = page;
      if (state.stack.at(-1)?.page !== page || page.saving || page.stale) return;
      if (state.stateRevision !== version || state.activeGroupId !== groupId) return leaveRevisionLabels(page);
      page.saving = true;
      state.pendingSwitch = null;
      page.requestId ??= nextRequestId('labels');
      renderWorkspace();
      const res = await sendCollab('collab.saveRevisionLabels', { groupId, seq, ...labels },
        { requestId: page.requestId, expectedStateRevision: version });
      if (state.stack.at(-1)?.page !== page || page.stale || groupId !== state.activeGroupId) return;
      page.saving = false;
      const denied = ['NOT_FOUND', 'NOT_AUTHORIZED'].includes(res.error?.code);
      if (denied || res.error?.code === 'CONFLICT' || state.stateRevision !== version ||
          (res.ok && (res.data?.groupId !== groupId || res.data.seq !== seq ||
            !Number.isSafeInteger(res.stateRevision) || res.stateRevision < version))) return leaveRevisionLabels(page, denied);
      if (!res.ok) {
        if (res.error?.outcome !== 'unknown') page.requestId = undefined;
        setNotice('error', '保存分类与标签失败', res.error?.message || '请重试。');
        renderWorkspace();
        return;
      }
      state.draftDirty = false;
      state.stateRevision = res.stateRevision;
      discardRevisionHistory(true);
      setNotice('ok', '已保存 v' + seq + ' 的分类、标签与收藏');
      renderWorkspace();
      await refreshCollaboration({ groupId });
    }

    function renderRevisionLabelsPage(page, focusHeading) {
      collabMain.append(pageHeader('v' + page.seq + ' · 分类、标签与收藏', focusHeading));
      if (!page.draft) {
        collabMain.append(element('div', 'loading', '正在读取分类与标签…'));
        if (!page.loading) void loadRevisionLabels(page);
        return;
      }
      const card = element('section', 'card');
      if (page.stale) card.append(element('div', 'banner warn', '修订已变化，已保留未保存的内容供复制。请返回重新打开修订。'));
      if (page.saving) card.append(element('div', 'loading', '正在保存…'));
      card.append(revisionLabelForm(page.draft, false, labels => saveRevisionLabels(page, labels), () => {
        page.requestId = undefined;
        state.draftDirty = true;
      }, page.saving || page.stale));
      collabMain.append(card);
    }
`;
