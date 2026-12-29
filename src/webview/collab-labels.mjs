import { localizedScript } from './localized-script.mjs';

export const collabLabelsScript = localizedScript(t => String.raw`
    function revisionLabelDraft(labels) {
      return { category: labels?.category || '', tags: labels?.tags?.join(${t('，', ', ')}) || '', favorite: !!labels?.favorite };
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
        return { error: ${t('请移除分类或标签中的无效字符。', 'Remove invalid characters from the category or tags.')} };
      }
      if (category.length > 32) return { error: ${t('分类最多 32 个字符。', 'Use up to 32 characters for a category.')} };
      if (values.length > 8 || values.some(tag => tag.length > 24)) {
        return { error: ${t('最多 8 个标签，每个标签最多 24 个字符。', 'Enter up to 8 tags of up to 24 characters each.')} };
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
        ['category', ${t('分类', 'Category')}, ${t('例如：接口约定', 'For example, API contracts')}],
        ['tags', ${t('标签', 'Tags')}, ${t('用逗号分隔，例如：回滚，兼容', 'Separate with commas, for example, rollback, compatibility')}]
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
      toggle.append(favorite, element('span', undefined, filter ? ${t('仅看收藏', 'Favorites only')} : ${t('收藏此修订', 'Favorite this revision')}));
      form.append(element('div', 'field-hint', filter
        ? ${t('分类和标签按完整名称匹配，多个标签需全部符合。', 'Use exact category and tag names. All selected tags must match.')} : ${t('分类最多 32 个字符，最多 8 个标签，每个最多 24 个字符。', 'Categories can have up to 32 characters. Use up to 8 tags of 24 characters each.')}), toggle, error);
      const apply = element('button', 'primary-button full', filter ? ${t('应用筛选', 'Apply filters')} : ${t('保存分类、标签与收藏', 'Save category, tags and favorite')});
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
      const reset = revisionButton('btn-reset-memory-labels', ${t('移除筛选', 'Remove filters')}, () => apply({}), 'link-button');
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
        toggle.textContent = open ? ${t('收起筛选', 'Collapse filters')} : labels ? [
          labels.category && ${t('分类 · ', 'Category · ')} + labels.category, labels.tags && countWithUnit(labels.tags.length, ${t(' 个标签', ' tag')}),
          labels.favorite && ${t('仅看收藏', 'Favorites only')}
        ].filter(Boolean).join(' · ') : ${t('按分类、标签或收藏筛选', 'Filter by category, tag or favorite')};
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
      setNotice('warn', ${t('分类与标签不可用', 'Category and tags unavailable')}, ${t('请刷新后重新打开可见修订。', 'Refresh and reopen a visible revision.')});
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
        setNotice('error', ${t('保存分类与标签失败', 'Could not save category and tags')}, res.error?.message || ${t('请重试。', 'Please try again.')});
        renderWorkspace();
        return;
      }
      state.draftDirty = false;
      state.stateRevision = res.stateRevision;
      discardRevisionHistory(true);
      setNotice('ok', ${t('已保存 v', 'Saved v')} + seq + ${t(' 的分类、标签与收藏', ' category, tags and favorite')});
      renderWorkspace();
      await refreshCollaboration({ groupId });
    }

    function renderRevisionLabelsPage(page, focusHeading) {
      collabMain.append(pageHeader('v' + page.seq + ${t(' · 分类、标签与收藏', ' · Category, tags and favorite')}, focusHeading));
      if (!page.draft) {
        collabMain.append(element('div', 'loading', ${t('正在读取分类与标签…', 'Loading category and tags…')}));
        if (!page.loading) void loadRevisionLabels(page);
        return;
      }
      const card = element('section', 'card');
      if (page.stale) card.append(element('div', 'banner warn', ${t('修订已变化，已保留未保存的内容供复制。请返回重新打开修订。', 'Revision changed. Unsaved content remains available to copy. Return and reopen the revision.')}));
      if (page.saving) card.append(element('div', 'loading', ${t('正在保存…', 'Saving…')}));
      card.append(revisionLabelForm(page.draft, false, labels => saveRevisionLabels(page, labels), () => {
        page.requestId = undefined;
        state.draftDirty = true;
      }, page.saving || page.stale));
      collabMain.append(card);
    }
`);

export const COLLAB_LABELS_SCRIPT = /* @__PURE__ */ collabLabelsScript();
