import { localizedScript } from './localized-script.mjs';

export const collabHandoffPagesScript = localizedScript(t => `
    const handoffLimit = 100;
    const prerequisiteLimitHint = ${t('本条修订和所有直接、间接前置去重后合计最多 ', 'This revision and all unique prerequisites can total at most ')} + handoffLimit + ${t(' 项。', ' items.')};
    const overflowHint = ${t('本条修订和全部前置去重后超过 ', 'This revision and its prerequisites exceed ')} + handoffLimit + ${t(' 项，无法生成交接预览。请在修订详情中选择「替代为新版本」，精简前置。', ' items. To preview a handoff, open the revision and choose Replace with new version to reduce its prerequisites.')};

    function sequenceLabel(seqs) {
      return seqs.map(seq => 'v' + seq).join(${t('、', ', ')});
    }

    function prerequisiteLabel(rev) {
      return sequenceLabel(rev.requiresSeqs || []);
    }

    const unavailableLinksHint = ${t('部分基版或前置已清除，无法查看。', 'Some base revisions or prerequisites have been erased.')};

    function publishDraft(rev) {
      return {
        sourceMemberId: '', topic: rev?.topic || 'api', subject: rev?.subject || 'note.' + Date.now().toString(36),
        prerequisites: rev ? prerequisiteLabel(rev) : '', title: rev?.title || '',
        body: rev?.body || '', risk: rev?.risk || 'normal'
      };
    }

    function renderPublishPage(page, focusHeading) {
      if (page.history) {
        if (page.comparison && (page.saving || page.comparison.version >= state.stateRevision)) {
          return renderHistoryReview(page, focusHeading);
        }
        page.comparison = undefined;
      }
      const replacing = page.baseSeq !== undefined;
      const heading = page.history ? ${t('私有摘录草稿', 'Private excerpt draft')}
        : replacing ? ${t('替代修订 v', 'Replace revision v')} + page.baseSeq : ${t('发布共享更新', 'Publish shared update')};
      collabMain.append(pageHeader(heading, focusHeading));
      if (page.history) collabMain.append(element('div', 'banner', ${t('仅保存在此页面。删除敏感信息，核对业务键和前置后再比较。', 'Kept only on this page. Redact sensitive details and check the business key and prerequisites before comparing.')}));

      if (page.stale) {
        collabMain.append(element('div', 'banner warn', ${t('原修订已变化或不可用，仅保留手工修改供复制。请返回重新核对。', 'The original revision changed or is unavailable. Your edits remain available to copy. Return and review it again.')}));
        const names = { title: ${t('标题', 'Title')}, body: ${t('正文', 'Body')}, prerequisites: ${t('前置修订', 'Prerequisites')}, topic: ${t('主题', 'Topic')}, risk: ${t('变更风险', 'Risk')}, sourceMemberId: ${t('来源成员', 'Source member')} };
        for (const [key, value] of Object.entries(page.draft)) {
          collabMain.append(element('div', 'field-label', names[key]), element('pre', 'pre-box', value || ${t('（已清空）', '(cleared)')}));
        }
        return;
      }
      page.draft ??= page.initialDraft ? { ...page.initialDraft } : publishDraft();

      // Optional quick-pick for replacing an existing active revision (placed outside <form> so form field indices stay stable)
      const activeChoices = [];
      const seenSeq = new Set();
      for (const rev of [...(state.activeGroup?.recentRevisions || []), ...(state.revisions || [])]) {
        if (rev.status === 'active' && !seenSeq.has(rev.seq)) {
          seenSeq.add(rev.seq);
          activeChoices.push(rev);
        }
      }
      if (activeChoices.length > 0 && !page.lockedBaseSeq && !page.history) {
        const quickBox = element('div', 'card');
        const quickBody = element('div', 'card-body');
        const quickField = element('label', 'field');
        quickField.append(element('span', 'field-label', ${t('发布方式（可快速替代现行修订）', 'Publish as a new revision or replace an active one')}));
        const quickSel = element('select', 'select-input');
        quickSel.id = 'select-replace-target';
        quickSel.setAttribute('aria-label', ${t('选择新建或替代已有修订', 'Choose to create or replace a revision')});
        const newOpt = element('option', undefined, ${t('新建独立修订', 'New independent revision')});
        newOpt.value = '';
        quickSel.append(newOpt);
        for (const rev of activeChoices) {
          const opt = element('option', undefined, ${t('替代 v', 'Replace v')} + rev.seq + ' · ' + rev.title + ' (' + rev.subject + ')');
          opt.value = String(rev.seq);
          if (page.baseSeq === rev.seq) opt.selected = true;
          quickSel.append(opt);
        }
        quickSel.addEventListener('change', () => {
          if (!quickSel.isConnected || state.stack.at(-1)?.page !== page) return;
          const chosenSeq = Number(quickSel.value);
          const target = activeChoices.find(item => item.seq === chosenSeq);
          if (chosenSeq && !target) return;
          if (page.draft.title === page.initialDraft?.title) page.draft.title = '';
          page.baseSeq = target?.seq;
          page.version = target && state.stateRevision;
          page.unavailableLinks = target?.unavailableLinks;
          page.initialDraft = target && publishDraft(target);
          if (!chosenSeq) {
            page.draft.prerequisites = '';
            page.draft.subject = 'note.' + Date.now().toString(36);
          } else {
            page.draft = { ...page.initialDraft, sourceMemberId: page.draft.sourceMemberId,
              title: page.draft.title || target.title, body: page.draft.body };
          }
          state.draftDirty = true;
          renderWorkspace();
        });
        quickField.append(quickSel);
        quickBody.append(quickField);
        quickBox.append(quickBody);
        collabMain.append(quickBox);
      }

      const card = element('section', 'card');
      const form = element('form', 'card-body');

      if (page.conflictMessage) {
        const conflict = element('div', 'banner error');
        conflict.append(
          element('div', 'banner-title', ${t('检测到版本或基线冲突（草稿已保留）', 'Version or base conflict (draft retained)')}),
          element('div', undefined, page.conflictMessage)
        );
        const refreshBtn = element('button', 'secondary-button', ${t('刷新最新状态', 'Refresh status')});
        refreshBtn.type = 'button';
        refreshBtn.addEventListener('click', async () => {
          await refreshCollaboration({ groupId: page.groupId });
        });
        conflict.append(refreshBtn);
        form.append(conflict);
      }

      const overview = state.activeGroup;
      const sourceField = element('label', 'field');
      sourceField.append(element('span', 'field-label', ${t('内容来源', 'Source')}));
      const sourceSel = element('select', 'select-input');
      const mgrOpt = element('option', undefined, ${t('项目管理者直接发布', 'Publish as project manager')});
      mgrOpt.value = '';
      sourceSel.append(mgrOpt);
      for (const m of overview.members) {
        const opt = element('option', undefined, ${t('代表会话：', 'On behalf of ')} + m.name + ' #' + shortId(m.sessionId) + ' (' + m.role + ')');
        opt.value = m.membershipId;
        if (page.draft.sourceMemberId === m.membershipId) opt.selected = true;
        sourceSel.append(opt);
      }
      if (page.history) {
        const author = element('option', undefined, page.history.name + ' #' + shortId(page.history.sessionId));
        author.value = page.history.membershipId;
        sourceSel.replaceChildren(author);
        sourceSel.value = author.value;
        sourceSel.disabled = true;
      } else if (page.draft.sourceMemberId && sourceSel.value !== page.draft.sourceMemberId) {
        const missing = element('option', undefined, ${t('原来源未加载，请继续加载或重新选择', 'Load more members or choose a different source')});
        missing.value = '';
        missing.disabled = missing.selected = true;
        sourceSel.append(missing);
      }
      sourceSel.addEventListener('change', () => { page.draft.sourceMemberId = sourceSel.value; state.draftDirty = true; });
      sourceField.append(sourceSel, element('span', 'field-hint', ${t('发起会话不会收到自己发布的待收项。', 'The publishing session does not receive its own updates.')}));

      const topicField = element('label', 'field');
      topicField.append(element('span', 'field-label', ${t('主题', 'Topic')}));
      const topicSel = element('select', 'select-input');
      for (const topic of TOPICS) {
        const opt = element('option', undefined, topic.label);
        opt.value = topic.id;
        if (page.draft.topic === topic.id) opt.selected = true;
        topicSel.append(opt);
      }
      topicSel.addEventListener('change', () => { page.draft.topic = topicSel.value; state.draftDirty = true; });
      topicField.append(topicSel);

      const subjectField = element('label', 'field');
      subjectField.append(element('span', 'field-label', ${t('业务键（稳定标识）', 'Business key (stable identifier)')}));
      const subjectInput = element('input', 'text-input');
      subjectInput.maxLength = 128;
      subjectInput.required = true;
      subjectInput.value = page.draft.subject;
      if (replacing) subjectInput.readOnly = true;
      subjectInput.addEventListener('input', () => { page.draft.subject = subjectInput.value; state.draftDirty = true; });
      subjectField.append(subjectInput, element('span', 'field-hint', replacing ? ${t('替代修订保持相同业务键，基于 v', 'The replacement keeps the same key and uses v')} + page.baseSeq + ${t(' 提交。', ' as its base.')} : ${t('例如 model.output 或 api.threshold；不同键可并存。', 'For example, model.output or api.threshold. Different keys can coexist.')}));

      const riskField = element('label', 'field');
      riskField.append(element('span', 'field-label', ${t('变更风险', 'Risk')}));
      const riskSel = element('select', 'select-input');
      for (const opt of [{ v: 'normal', l: ${t('普通更新', 'Regular update')} }, { v: 'critical', l: ${t('关键变更（始终逐项确认）', 'Critical change (always confirm individually)')} }]) {
        const node = element('option', undefined, opt.l);
        node.value = opt.v;
        if (page.draft.risk === opt.v) node.selected = true;
        riskSel.append(node);
      }
      riskSel.addEventListener('change', () => { page.draft.risk = riskSel.value; state.draftDirty = true; });
      riskField.append(riskSel);

      const titleField = element('label', 'field');
      titleField.append(element('span', 'field-label', ${t('标题', 'Title')}));
      const titleInput = element('input', 'text-input');
      titleInput.maxLength = 64;
      titleInput.required = true;
      titleInput.placeholder = ${t('例如：模型输出改为多标签 [B,8]', 'For example, model output now uses multiple labels [B,8]')};
      titleInput.value = page.draft.title;
      titleInput.addEventListener('input', () => { page.draft.title = titleInput.value; state.draftDirty = true; });
      titleField.append(titleInput);

      const bodyField = element('label', 'field');
      const bodyLabel = element('span', 'field-label');
      const charCount = element('span', 'section-note', (page.draft.body || '').length + ' / 800');
      bodyLabel.append(element('span', undefined, ${t('变更正文与依据', 'Change and rationale')}), charCount);
      bodyField.append(bodyLabel);
      const bodyInput = element('textarea', 'textarea-input');
      bodyInput.maxLength = 800;
      bodyInput.required = true;
      bodyInput.placeholder = ${t('写清已确认事实、变更内容及待确认项（最多 800 字符）', 'State the facts, changes and open questions (up to 800 characters)')};
      bodyInput.value = page.draft.body;
      bodyInput.addEventListener('input', () => {
        page.draft.body = bodyInput.value;
        charCount.textContent = bodyInput.value.length + ' / 800';
        state.draftDirty = true;
      });
      bodyField.append(bodyInput);

      const dependencyField = element('div', 'field');
      const dependencyInput = element('input', 'text-input');
      dependencyInput.id = 'input-requires-seqs';
      dependencyInput.value = page.draft.prerequisites || '';
      dependencyInput.placeholder = ${t('例如 v2, v5', 'For example, v2, v5')};
      dependencyInput.addEventListener('input', () => {
        page.draft.prerequisites = dependencyInput.value;
        state.draftDirty = true;
      });
      const dependencyLabel = element('label', 'field-label', ${t('前置修订（可选）', 'Prerequisites (optional)')});
      dependencyLabel.htmlFor = dependencyInput.id;
      dependencyField.append(dependencyLabel, dependencyInput,
        element('span', 'field-hint', ${t('填写本组有效版本号，用逗号分隔。', 'Enter active revision numbers in this group, separated by commas. ')} + prerequisiteLimitHint +
          ${t('前置失效后将暂缓输出本条。替代时保留原依赖，清空可移除。', ' An invalid prerequisite blocks delivery. Replacements retain dependencies unless you clear this field.')}));
      const choices = activeChoices.filter(rev => rev.seq !== page.baseSeq);
      if (choices.length) {
        const picker = element('select', 'select-input');
        picker.id = 'select-add-prerequisite';
        picker.setAttribute('aria-label', ${t('添加前置修订', 'Add prerequisite')});
        const empty = element('option', undefined, ${t('从已加载的有效修订中添加…', 'Select a loaded active revision…')});
        empty.value = '';
        picker.append(empty);
        for (const rev of choices) {
          const option = element('option', undefined, 'v' + rev.seq + ' · ' + rev.title);
          option.value = String(rev.seq);
          picker.append(option);
        }
        picker.addEventListener('change', () => {
          if (!picker.value) return;
          const existing = dependencyInput.value.trim();
          dependencyInput.value = (existing ? existing + ', ' : '') + 'v' + picker.value;
          page.draft.prerequisites = dependencyInput.value;
          state.draftDirty = true;
          picker.value = '';
        });
        dependencyField.append(picker);
      }

      const impactBox = element('div', 'banner');
      impactBox.id = 'publish-impact-preview';
      function updateImpactPreview() {
        impactBox.replaceChildren();
        const topic = topicSel.value;
        const sourceId = sourceSel.value;
        if (sourceId !== page.draft.sourceMemberId) {
          impactBox.append(element('div', 'field-hint', ${t('请先确认发布者，再核对订阅成员。', 'Choose the publisher before reviewing subscribers.')}));
          return;
        }
        const subscribed = overview.members.filter(m => m.topics.includes(topic));
        const targets = subscribed.filter(m => m.membershipId !== sourceId);
        const activeTargets = targets.filter(m => m.mode !== 'paused');
        const pausedTargets = targets.filter(m => m.mode === 'paused');
        const hidden = Math.max(0, (overview.subscribersByTopic[topic] || 0) - subscribed.length);
        const total = targets.length + hidden;
        const titleText = total > 0
          ? ${t('共 ', 'Subscribers · ')} + total + ${t(' 位成员订阅「', ' for “')} + topicLabel(topic) + ${t('」（不含发布者，含暂停接收）', '” (excludes the publisher, includes paused sessions)')}
          : ${t('当前「', 'No other subscribers for “')} + topicLabel(topic) + ${t('」主题暂无其他订阅成员', '”')};
        impactBox.append(element('div', 'banner-title', titleText));
        if (hidden) {
          impactBox.append(element('div', 'field-hint', ${t('还有 ', 'Subscribers not loaded · ')} + hidden + ${t(' 位订阅成员未加载。', '')}));
        }
        if (activeTargets.length > 0) {
          impactBox.append(element('div', 'field-hint', ${t('待交接：', 'Pending · ')} + activeTargets.map(m => m.name).join(${t('、', ', ')})));
        }
        if (pausedTargets.length > 0) {
          impactBox.append(element('div', 'field-hint', ${t('已暂停接收：', 'Paused · ')} + pausedTargets.map(m => m.name).join(${t('、', ', ')})));
        }
        if (total === 0) {
          impactBox.append(element('div', 'field-hint', ${t('发布后仍会记录在共享记忆中，后续订阅该主题的成员可见。', 'This update remains in shared memory for future subscribers.')}));
        }
      }
      sourceSel.addEventListener('change', updateImpactPreview);
      topicSel.addEventListener('change', updateImpactPreview);
      updateImpactPreview();

      const submit = element('button', 'primary-button full', replacing ? ${t('确认发布替代版本', 'Publish replacement')} : ${t('发布到协作组', 'Publish to group')});
      submit.id = 'btn-submit-publish';
      submit.type = 'submit';
      if (page.history) {
        form.id = 'history-draft';
        if (page.expired) {
          submit.disabled = true;
          form.append(element('div', 'banner warn', ${t('来源已变化或选择已过期。请返回目录，刷新后重新选择会话。', 'Source changed or selection expired. Refresh the list and select the session again.')}));
        }
        subjectInput.id = 'history-draft-subject';
        titleInput.id = 'history-draft-title';
        bodyInput.id = 'history-draft-body';
        submit.textContent = ${t('与现行约定比较', 'Compare with current agreement')};
      }
      const review = replacing && page.unavailableLinks === true && element('input');
      if (review) {
        review.type = 'checkbox';
        review.id = 'publish-review-prerequisites';
        const label = element('label', 'check-item');
        label.append(review, element('span', undefined, ${t('我已重新核对前置修订', 'I reviewed the prerequisites again')}));
        form.append(element('div', 'banner warn', unavailableLinksHint + ${t('请重新核对前置。提交只保留当前填写的前置，留空将清除全部前置。', ' Check the prerequisites again. Only the entries shown will be saved. Leaving the field blank removes them all.')}), label);
        submit.disabled = true;
        review.addEventListener('change', () => { submit.disabled = !review.checked; });
        dependencyInput.addEventListener('input', () => { review.checked = false; submit.disabled = true; });
        dependencyField.addEventListener('change', event => {
          if (event.target !== dependencyInput) { review.checked = false; submit.disabled = true; }
        });
      }
      let publishReqId = nextRequestId('pub');

      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled || !form.isConnected || state.stack.at(-1)?.page !== page ||
            (review && !review.checked) || (replacing && page.version !== state.stateRevision)) return;
        if (sourceSel.value !== page.draft.sourceMemberId) {
          setNotice('warn', ${t('请确认内容来源', 'Confirm the source')}, ${t('请继续加载成员，或重新选择发布者。', 'Load more members or choose another publisher.')});
          return;
        }
        const raw = dependencyInput.value.trim();
        const requiresSeqs = raw ? raw.split(/[,，、]/).map(value => {
          const token = value.trim();
          return /^v?[1-9][0-9]*$/i.test(token) ? Number(token.replace(/^v/i, '')) : NaN;
        }) : [];
        if (requiresSeqs.length >= handoffLimit || !requiresSeqs.every(Number.isSafeInteger) ||
            new Set(requiresSeqs).size !== requiresSeqs.length || requiresSeqs.includes(page.baseSeq)) {
          setNotice('warn', ${t('请核对前置修订', 'Check prerequisites')}, ${t('最多填写 ', 'Enter up to ')} + (handoffLimit - 1) + ${t(' 个不同的正整数，不能包含正在替代的版本。', ' distinct positive integers. Exclude the version being replaced. ')} + prerequisiteLimitHint);
          dependencyInput.focus();
          return;
        }
        submit.disabled = true;
        if (review) review.disabled = true;
        const proposed = {
          groupId: page.groupId,
          ...(sourceSel.value ? { sourceMemberId: sourceSel.value } : {}),
          subject: subjectInput.value,
          ...(replacing ? { baseSeq: page.baseSeq } : {}),
          ...(replacing || requiresSeqs.length ? { requiresSeqs } : {}),
          topic: topicSel.value,
          title: titleInput.value,
          body: bodyInput.value,
          risk: riskSel.value
        };
        if (page.history) return compareHistoryDraft(page, {
          ...proposed, subject: proposed.subject.normalize('NFC').trim(), title: proposed.title.normalize('NFC').trim()
        }, submit);
        const res = await sendCollab('collab.publish', proposed, { requestId: publishReqId,
          expectedStateRevision: replacing ? page.version : state.stateRevision });
        if (state.stack.at(-1)?.page !== page) return;
        if (review) review.disabled = false;
        submit.disabled = review && !review.checked;
        if (!res.ok) {
          if (replacing && revisionAccessLost(res)) return invalidateRevisionSearch(${t('原修订已失效', 'Original revision unavailable')});
          if (res.error?.outcome !== 'unknown') publishReqId = nextRequestId('pub');
          if (res.error?.code === 'REVISION_CONFLICT' || res.error?.code === 'CONFLICT') {
            page.conflictMessage = res.error.message;
            renderWorkspace();
          } else if (res.error?.code === 'INVALID_INPUT' && requiresSeqs.length) {
            setNotice('error', ${t('发布失败', 'Could not publish')}, prerequisiteLimitHint + ${t('请精简超限的前置，并确认各版本仍有效，且不依赖被替代的旧版。', ' Reduce the number of prerequisites. Check that all versions remain active and none depends on the version being replaced.')});
          } else {
            setNotice('error', ${t('发布失败', 'Could not publish')}, res.error?.message || '');
          }
          return;
        }
        publishReqId = nextRequestId('pub');
        state.draftDirty = false;
        state.stack = [];
        clearRevisions();
        setNotice('ok', ${t('已发布 v', 'Published v')} + res.data.seq, titleInput.value.trim());
        await refreshCollaboration({ groupId: page.groupId });
      });

      form.append(sourceField);
      if (overview.nextMemberCursor) form.append(memberPageButton(overview, page));
      form.append(topicField, subjectField, riskField, titleField, bodyField, dependencyField, impactBox, submit);
      card.append(form);
      collabMain.append(card);
    }

    function openMemberChecklist(groupId, member, button, targetSeq) {
      if (state.activeGroup?.group.id !== groupId) return;
      const { membershipId, sessionId, name, agent } = member;
      const pinned = targetSeq || !state.activeGroup.members.some(m => m.membershipId === membershipId && m.sessionId === sessionId);
      pushPage({
        kind: 'syncChecklist', groupId, initialMemberId: membershipId, targetSeq,
        targetMember: pinned ? { groupId, membershipId, sessionId, name, agent } : undefined
      }, button);
    }

    function checklistMembers(page) {
      return page.targetMember ? [page.targetMember] : state.activeGroup?.members || [];
    }

    function checklistMember(page, receiver) {
      return checklistMembers(page).find(m => m.membershipId === receiver.membershipId &&
        m.sessionId === receiver.sessionId && m.agent === receiver.agent);
    }

    function currentReceiver(page, receiver) {
      return state.stack.at(-1)?.page === page && page.receiver === receiver &&
        state.activeGroup?.group.id === page.groupId && checklistMember(page, receiver);
    }

    function refreshChecklist(page) {
      const receiver = page.receiver;
      const member = receiver && checklistMember(page, receiver);
      if (!member) {
        page.receiver = undefined;
        return renderWorkspace();
      }
      if (receiver.revision !== state.stateRevision) page.targetSeq = undefined;
      void loadMemberInboxForChecklist(page, member, false, receiver.includeReceived, receiver);
    }

    function sameDeliveries(previous, inbox) {
      return previous.items.length === inbox.items.length && inbox.items.every((item, i) => {
        const old = previous.items[i];
        return old.seq === item.seq && old.state === item.state && old.evidence === item.evidence &&
          old.approvalExpiresAtMs === item.approvalExpiresAtMs;
      });
    }

    async function loadMemberInboxForChecklist(page, member, append = false, includeReceived = false, reviewed) {
      const previous = page.receiver;
      const receiver = append ? previous : { membershipId: member.membershipId, sessionId: member.sessionId,
        agent: member.agent, selectedSeqs: new Set(), includeReceived, receipt: reviewed?.receipt };
      // Seek directly to the requested revision. Selection and receipt remain explicit.
      const targetSeq = !append && page.targetSeq;
      const beforeSeq = append ? receiver.inbox.nextCursor : targetSeq ? targetSeq + 1 : undefined;
      if (append && (!beforeSeq || !currentReceiver(page, receiver))) return;
      if (!append) {
        // Each load owns a new selection, even when switching A -> B -> A.
        page.receiver = receiver;
        page.initialMemberId = member.membershipId;
        if (previous) renderWorkspace();
      }
      const res = await sendCollab('collab.getSession', {
        sessionId: member.sessionId, ...(receiver.includeReceived ? {} : { pendingOnly: true }),
        ...(beforeSeq && { beforeSeq }), ...(targetSeq && !includeReceived && { limit: 1 })
      });
      if (!currentReceiver(page, receiver) || (append && receiver.inbox.nextCursor !== beforeSeq)) return;
      if (append && res.ok && receiver.revision !== res.stateRevision) {
        setNotice('warn', ${t('清单已更新', 'Checklist updated')}, ${t('已重新加载，请重新勾选待接收修订。', 'The list was reloaded. Select the pending revisions again.')});
        return loadMemberInboxForChecklist(page, member);
      }
      if (!res.ok || !Number.isSafeInteger(res.stateRevision) || res.stateRevision < state.stateRevision ||
          !matchesInbox(res.data, member.sessionId, page.groupId, receiver.membershipId) ||
          (member.agent && res.data.detail.session.agent !== member.agent) ||
          (targetSeq && (res.data.inbox.items[0]?.seq !== targetSeq || res.stateRevision !== state.stateRevision))) {
        if (!append) receiver.failed = true;
        setNotice('error', ${t('读取接收清单失败', 'Could not load the receipt checklist')}, res.error?.message || ${t('成员或修订已变化，请返回更新。', 'A member or revision changed. Go back and refresh.')});
      } else {
        const inbox = res.data.inbox;
        receiver.inbox = append ? { ...inbox, items: mergePage(receiver.inbox.items, inbox.items, 'seq') } : inbox;
        receiver.mode = res.data.detail.session.mode;
        receiver.revision = res.stateRevision;
        // Delivery evidence can change without advancing the project revision.
        if (reviewed?.revision === receiver.revision && reviewed.mode === receiver.mode &&
            sameDeliveries(reviewed.inbox, inbox)) {
          receiver.selectedSeqs = reviewed.selectedSeqs;
          if (reviewed.preview?.stateRevision === receiver.revision && reviewed.preview.expiresAtMs > Date.now()) {
            receiver.preview = reviewed.preview;
            receiver.copied = reviewed.copied;
          }
        }
      }
      renderWorkspace();
    }

    function bindReceipt(button, page, receiver, preview) {
      let requestId = nextRequestId('rcpt');
      if (receiver.receipt) button.disabled = true;
      button.addEventListener('click', async () => {
        if (button.disabled || receiver.receipt || !currentReceiver(page, receiver) || (preview && preview !== receiver.preview)) return;
        const seqs = preview ? preview.seqs : Array.from(receiver.selectedSeqs).sort((a, b) => a - b);
        // A selection change replaces the preview, but keeps this submitted receipt.
        const receipt = receiver.receipt = {};
        button.disabled = true;
        const res = await sendCollab('collab.confirmReceipt', {
          groupId: page.groupId, membershipId: receiver.membershipId, seqs
        }, { requestId, expectedStateRevision: preview?.stateRevision ?? receiver.revision });
        if (page.receiver?.receipt !== receipt || !currentReceiver(page, page.receiver)) return;
        delete page.receiver.receipt;
        if (!res.ok) {
          button.disabled = false;
          if (res.error?.outcome !== 'unknown') requestId = nextRequestId('rcpt');
          setNotice('error', ${t('核实接收失败', 'Could not verify receipt')}, res.error?.message || '');
          if (!button.isConnected) renderWorkspace();
          return;
        }
        state.stateRevision = Math.max(state.stateRevision, res.stateRevision);
        setNotice('ok', ${t('已记录手工接收回执', 'Manual receipt recorded')}, ${t('已确认 ', 'Receipt confirmed for ')} + seqs.map(s => 'v' + s).join(', ') + ${t('（不代表已完成适配或测试通过）。', ' (implementation and tests still need verification).')});
        const member = checklistMembers(page).find(m => m.membershipId === receiver.membershipId);
        page.targetSeq = undefined;
        const parent = state.stack.at(-2)?.page;
        if (parent?.kind === 'revisionDetail' && parent.version !== state.stateRevision) {
          // Keep the navigation target, never display the old body under the receipt's new version.
          const { groupId, seq } = parent.revision;
          parent.revision = { groupId, seq };
          parent.version = state.stateRevision;
          parent.confirmAction = null;
        }
        void loadMemberInboxForChecklist(page, member);
        if (parent?.kind === 'sessionDetail' && parent.detail.membership?.membershipId === member.membershipId) {
          void refreshReceiptParent(parent, member);
        } else if (parent?.kind === 'revisionDetail') {
          void loadDeliveryPage(parent, []);
        }
        // A receipt advances the project revision. Rebuild all lists before paging again.
        await refreshCollaboration({ groupId: page.groupId, skipRevisions: true,
          keepReceiver: page.targetMember ? undefined : member.membershipId });
      });
    }

    function approvalLabel(item, agent) {
      if (isAntigravity(agent) || !item.approvalExpiresAtMs) return '';
      return item.approvalExpiresAtMs > Date.now()
        ? ${t(' · 读取许可至 ', ' · Read access until ')} + formatTime(item.approvalExpiresAtMs) : ${t(' · 读取许可已过期', ' · Read access expired')};
    }

    function renderApproval(page, receiver, preview, container) {
      if (receiver.inbox.items.some(item => (item.evidence || item.state === 'received') && receiver.selectedSeqs.has(item.seq))) {
        container.append(element('div', 'field-hint', ${t('所选版本已有发送记录。核实后可手工交接，重新授权请只选未发送的版本。', 'Some selected versions have delivery records. Verify before manual handoff. To grant access again, select only unsent versions.')}));
        return;
      }
      const { bindingSuffix, criticalSeqs } = preview.approval;
      const boxes = [];
      const approve = element('button', 'secondary-button full', ${t('批准读取所选 ', 'Grant read access (')} + preview.seqs.length + ${t(' 项', ')')});
      approve.type = 'button';
      approve.id = 'btn-approve-context';
      approve.disabled = criticalSeqs.length > 0;
      container.append(element('div', 'field-hint', ${t('仅限 ', 'Only the ')} + preview.targetName + ${t(' 绑定的 ', ' profile’s paired ')} + preview.targetAgent +
        ${t(' 根会话（…', ' root session (…')} + bindingSuffix + ${t('）在 15 分钟内按需拉取本次共享上下文。读取不代表确认收到。', ') can pull this shared context on demand for 15 minutes. Reading does not confirm receipt.')}));
      for (const seq of criticalSeqs) {
        const row = element('label', 'check-row');
        const box = element('input');
        box.type = 'checkbox';
        box.id = 'approve-critical-' + seq;
        box.checked = false;
        boxes.push(box);
        box.addEventListener('change', () => { approve.disabled = boxes.some(input => !input.checked); });
        row.append(box, element('span', undefined, ${t('已核对关键变更 v', 'Reviewed critical change v')} + seq + ${t('，允许该目标读取', ' and allow this target to read it')}));
        container.append(row);
      }
      approve.addEventListener('click', async () => {
        if (approve.disabled || boxes.some(box => !box.checked) ||
            !currentReceiver(page, receiver) || receiver.preview !== preview) return;
        approve.disabled = true;
        boxes.forEach(box => { box.disabled = true; });
        const res = await sendCollab('collab.approveContext', { previewId: preview.previewId, criticalSeqs });
        if (!currentReceiver(page, receiver) || receiver.preview !== preview) return;
        receiver.preview = null;
        if (!res.ok) {
          setNotice('warn', ${t('请核对读取许可', 'Check read access')}, res.error?.message || ${t('重新生成预览后再试。', 'Generate a new preview and try again.')});
          renderWorkspace();
          return;
        }
        state.stateRevision = res.stateRevision;
        setNotice('ok', ${t('已批准读取，接收待核实', 'Read access granted. Verify receipt separately.')}, ${t('许可至 ', 'Access until ')} + formatTime(res.data.approvalExpiresAtMs) +
          ${t('。可在会话详情的接收记录中逐项撤销。', '. You can revoke each permission under Receipt history in session details.')});
        const member = checklistMembers(page).find(m => m.membershipId === receiver.membershipId);
        const parent = state.stack.at(-2)?.page;
        if (parent?.kind === 'sessionDetail' && parent.detail.membership?.membershipId === member.membershipId) {
          void refreshReceiptParent(parent, member);
        }
        await loadMemberInboxForChecklist(page, member);
      });
      container.append(approve);
    }

    function renderSyncChecklistPage(page, focusHeading) {
      collabMain.append(pageHeader(${t('同步清单与手工交接', 'Checklist and manual handoff')}, focusHeading));
      const members = checklistMembers(page);
      if (page.receiver && !checklistMember(page, page.receiver)) page.receiver = undefined;
      if (state.activeGroup?.group.id !== page.groupId || !members.length) {
        collabMain.append(element('div', 'banner', ${t('当前组内没有活跃成员。', 'No active members in this group.')}));
        return;
      }

      const activeReceivers = members.filter(m => m.mode !== 'paused');
      const pausedReceivers = members.filter(m => m.mode === 'paused');

      if (!page.receiver) {
        const preferred = page.initialMemberId
          ? members.find(m => m.membershipId === page.initialMemberId)
          : activeReceivers.find(m => m.counts.approval + m.counts.ready > 0) || activeReceivers[0] || members[0];
        if (!preferred) {
          collabMain.append(element('div', 'banner', state.activeGroup.nextMemberCursor
            ? ${t('目标会话不在已加载的成员中，请继续加载。', 'Load more members to find the target session.')} : ${t('目标会话已不在此组，请返回并重新选择。', 'The target session left the group. Go back and choose another.')}));
          if (state.activeGroup.nextMemberCursor) collabMain.append(memberPageButton(state.activeGroup));
          return;
        }
        void loadMemberInboxForChecklist(page, preferred);
      }
      const receiver = page.receiver;
      const agent = members.find(member => member.membershipId === receiver.membershipId)?.agent;

      const selCard = element('section', 'card');
      const selBody = element('div', 'card-body');
      const label = element('label', 'field');
      label.append(element('span', 'field-label', page.targetMember ? ${t('接收会话', 'Receiving session')} : ${t('选择接收会话（单目标交接）', 'Select a single receiving session')}));
      const select = element('select', 'select-input');
      for (const m of members) {
        const suffix = page.targetMember ? '' : m.mode === 'paused' ? ${t(' [暂停接收]', ' [paused]')} :
          ' (' + (m.counts.approval + m.counts.ready + (m.counts.blocked || 0)) + ${t(' 项未接收)', ' pending)')};
        const opt = element('option', undefined, m.name + ' #' + shortId(m.sessionId) + ' · ' + m.agent + suffix);
        opt.value = m.membershipId;
        if (m.membershipId === receiver.membershipId) opt.selected = true;
        select.append(opt);
      }
      select.disabled = Boolean(page.targetMember);
      select.addEventListener('change', () => {
        const member = members.find(m => m.membershipId === select.value);
        if (member) void loadMemberInboxForChecklist(page, member);
      });
      label.append(select);
      selBody.append(label);
      if (page.targetSeq && receiver.inbox) selBody.append(element('div', 'field-hint',
        ${t('已定位 v', 'Located v')} + page.targetSeq + ${t('。请逐项勾选，实际收到后再人工确认。', '. Select each revision and confirm only after verifying receipt.')}));
      if (!page.targetMember && state.activeGroup.nextMemberCursor) {
        const totals = state.activeGroup.counts;
        const loaded = members.reduce((n, m) => n + m.counts.approval + m.counts.ready, 0);
        const remaining = totals.approval + totals.ready - loaded;
        if (remaining > 0) selBody.append(element('div', 'field-hint', ${t('未加载的成员还有 ', 'Pending handoffs for members not loaded · ')} + remaining + ${t(' 项待交接。', '')}));
        selBody.append(memberPageButton(state.activeGroup));
      }
      if (pausedReceivers.length > 0) {
        selBody.append(element('div', 'field-hint', ${t('已暂停接收：', 'Paused · ')} + pausedReceivers.map(m => m.name).join(${t('、', ', ')})));
      }
      selCard.append(selBody);
      collabMain.append(selCard);

      if (!receiver.inbox) {
        if (receiver.failed) {
          const retry = element('button', 'secondary-button', ${t('重试读取接收清单', 'Retry loading the checklist')});
          retry.type = 'button';
          retry.addEventListener('click', () => {
            const member = members.find(m => m.membershipId === receiver.membershipId);
            if (member) void loadMemberInboxForChecklist(page, member);
          });
          collabMain.append(retry);
        } else {
          collabMain.append(element('div', 'loading', ${t('正在加载接收清单...', 'Loading checklist…')}));
        }
        return;
      }

      const { items: pendingItems, counts, nextCursor } = receiver.inbox;
      const pendingCount = counts.total - counts.received;
      const selectedSeqs = receiver.selectedSeqs;
      function updateSelection(seqs) {
        if (!currentReceiver(page, receiver)) return;
        if (seqs.size > handoffLimit) {
          setNotice('warn', ${t('单次最多接收 ', 'Select up to ')} + handoffLimit + ${t(' 项', ' items')}, ${t('请分批勾选并核实。', 'Select and verify in batches.')});
        } else {
          page.receiver = { ...receiver, selectedSeqs: seqs, preview: null, copied: false };
        }
        renderWorkspace();
      }

      const listSec = section(receiver.includeReceived ? ${t('交接修订（含已接收）', 'Handoff revisions (including received)')} : ${t('待交接修订', 'Pending revisions')}, pendingCount + ${t(' 项未接收', ' pending')} +
        (nextCursor ? ${t(' · 已加载 ', ' · Loaded ')} + pendingItems.length : ''));
      if (receiver.mode === 'paused') {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', ${t('该会话当前处于「暂停接收」，请先在会话详情恢复接收后再生成交接。', 'Receipts are paused. Resume them in session details before generating a handoff.')}));
        listSec.append(note);
        collabMain.append(listSec);
        return;
      }

      if (pendingCount === 0) {
        const note = element('div', 'card-body');
        note.append(element('div', 'field-hint', ${t('该会话当前无待接收修订。', 'This session has no pending revisions.')}));
        const nextPending = activeReceivers.find(m => m.membershipId !== receiver.membershipId && (m.counts.approval + m.counts.ready) > 0);
        if (nextPending) {
          const nextBtn = element('button', 'primary-button', ${t('下一位待交接成员 · ', 'Next recipient · ')} + nextPending.name + ' (' + (nextPending.counts.approval + nextPending.counts.ready) + ${t(' 项)', ' pending)')});
          nextBtn.type = 'button';
          nextBtn.addEventListener('click', () => {
            void loadMemberInboxForChecklist(page, nextPending);
          });
          note.append(nextBtn);
        }
        listSec.append(note);
        collabMain.append(listSec);
        return;
      }

      const blocked = item => item.state === 'blocked' || item.prerequisiteCheck === 'overflow' || item.prerequisiteCheck === 'unavailable';
      const requiredSeqs = item => item.prerequisiteCheck?.selectSeqs ?? item.requiresSeqs;
      if (receiver.includeReceived || (counts.received && pendingItems.some(item => !blocked(item) && requiredSeqs(item)?.length))) {
        const toggle = element('button', 'link-button', receiver.includeReceived ? ${t('只看待接收', 'Pending only')} : ${t('显示已接收的前置修订', 'Show received prerequisites')});
        toggle.type = 'button';
        toggle.id = 'btn-toggle-received';
        toggle.addEventListener('click', () => {
          if (!currentReceiver(page, receiver)) return;
          const member = members.find(m => m.membershipId === receiver.membershipId);
          return loadMemberInboxForChecklist(page, member, false, !receiver.includeReceived);
        });
        listSec.append(toggle, element('div', 'field-hint', ${t('切换列表会清空勾选。已接收的前置可单独勾选用于手工交接。', 'Changing lists clears your selections. You can select received prerequisites for a manual handoff.')}));
      }
      if (pendingItems.some(item => item.evidence)) {
        listSec.append(element('div', 'field-hint',
          ${t('传输过的更新不会自动重发。请核对原会话，只勾选实际收到的版本，再点「直接核实已收到」。缺失项可手工交接。', 'Sent updates are never resent automatically. Check the original session, select only versions received and choose Verify receipt directly. Hand off missing items manually.')}));
      }
      const normalPending = pendingItems.filter(item =>
        item.state !== 'received' && item.risk === 'normal' && !item.evidence && !blocked(item));
      if (normalPending.length > 0) {
        const available = normalPending.filter(item => !selectedSeqs.has(item.seq));
        const remaining = handoffLimit - selectedSeqs.size;
        const label = available.length > remaining ? ${t('勾选前 ', 'Select regular items (first ')} + remaining + ${t(' 个普通项', ')')}
          : nextCursor ? ${t('勾选已加载普通项', 'Select loaded regular items')} : ${t('勾选全部普通项', 'Select all regular items')};
        const selectNormalBtn = element('button', 'link-button', label);
        selectNormalBtn.id = 'btn-select-normal';
        selectNormalBtn.disabled = remaining === 0 || !available.length;
        selectNormalBtn.type = 'button';
        selectNormalBtn.addEventListener('click', () => {
          updateSelection(new Set([...selectedSeqs, ...available.slice(0, remaining).map(item => item.seq)]));
        });
        listSec.firstChild.append(selectNormalBtn);
      }

      const listWrap = element('div', 'row-list');
      for (const item of pendingItems) {
        const row = element('label', 'check-row');
        const box = element('input');
        box.type = 'checkbox';
        box.checked = selectedSeqs.has(item.seq);
        box.addEventListener('change', () => {
          const next = new Set(selectedSeqs);
          if (box.checked) next.add(item.seq);
          else next.delete(item.seq);
          updateSelection(next);
        });
        const info = element('div');
        const head = element('div', 'row-head');
        head.append(
          element('span', 'row-title', 'v' + item.seq + ' · ' + item.title),
          element('span', 'tag' + (item.risk === 'critical' ? ' critical' : ''), item.risk === 'critical' ? ${t('关键变更 · 逐条勾选', 'Critical change · Select individually')} : ${t('普通更新', 'Regular update')})
        );
        info.append(head, element('div', 'row-sub', topicLabel(item.topic) + ' · ' + inboxStateLabel(item, agent) + approvalLabel(item, agent)));
        const check = item.prerequisiteCheck;
        if (blocked(item)) {
          info.append(element('div', 'field-hint', check === 'overflow' ? overflowHint :
            ${t('前置已失效或不在接收会话的订阅范围内，请核对版本与订阅。', 'A prerequisite is inactive or outside the recipient’s subscriptions. Check versions and subscriptions.')}));
        } else {
          if (check?.knownSeqs.length) info.append(element('div', 'field-hint',
            ${t('接收会话发布的 ', 'Recipient published ')} + sequenceLabel(check.knownSeqs) + ${t(' 作为已知前置核对，无需勾选。仅支持手工交接。', ' so these prerequisites do not need selection. Manual handoff only.')}));
          const required = requiredSeqs(item);
          if (required?.length) info.append(element('div', 'field-hint', ${t('需同时勾选前置修订 ', 'Also select prerequisites ')} + sequenceLabel(required)));
          if (item.seq === page.targetSeq && required?.some(seq => !pendingItems.some(rev => rev.seq === seq))) {
            const load = receiver.includeReceived ? ${t('加载更多修订', 'Load more revisions')} : counts.received ? ${t('显示已接收的前置修订', 'Show received prerequisites')} : ${t('加载更多待接收', 'Load more pending')};
            info.append(element('div', 'field-hint', ${t('点「', 'Select “')} + load + ${t('」加载更早的前置，再逐项勾选。', '” to load earlier prerequisites, then select them individually.')}));
          }
        }
        row.append(box, info);
        listWrap.append(row);
        if (blocked(item)) {
          const review = element('button', 'link-button', ${t('查看 v', 'View v')} + item.seq + ${t(' 并核对前置', ' and check prerequisites')});
          review.type = 'button';
          review.id = 'btn-review-prerequisites-' + item.seq;
          review.addEventListener('click', () => openRevisionDetail(page.groupId, item.seq, review));
          listWrap.append(review);
        }
      }
      listSec.append(listWrap);
      if (nextCursor) {
        const more = element('button', 'secondary-button', receiver.includeReceived ? ${t('加载更多修订', 'Load more revisions')} : ${t('加载更多待接收', 'Load more pending')});
        more.type = 'button';
        more.id = 'btn-more-pending';
        more.addEventListener('click', () => {
          if (!currentReceiver(page, receiver)) return;
          more.disabled = true;
          const member = members.find(m => m.membershipId === receiver.membershipId);
          return loadMemberInboxForChecklist(page, member, true);
        });
        listSec.append(more);
      }

      const actionWrap = element('div', 'card-body');
      const genBtn = element('button', 'primary-button full', ${t('生成交接预览（已选 ', 'Preview handoff (')} + selectedSeqs.size + ${t(' 项）', ')')});
      genBtn.id = 'btn-gen-preview';
      genBtn.type = 'button';
      genBtn.disabled = selectedSeqs.size === 0 || pendingItems.some(item => selectedSeqs.has(item.seq) && blocked(item));
      genBtn.addEventListener('click', async () => {
        if (!currentReceiver(page, receiver)) return;
        genBtn.disabled = true;
        const res = await sendCollab('collab.preview', {
          groupId: page.groupId,
          membershipId: receiver.membershipId,
          seqs: Array.from(selectedSeqs).sort((a, b) => a - b)
        });
        if (!currentReceiver(page, receiver)) return;
        genBtn.disabled = false;
        if (!res.ok || res.data.membershipId !== receiver.membershipId || res.data.groupId !== page.groupId ||
            (agent && res.data.targetAgent !== agent)) {
          setNotice('error', ${t('生成预览失败', 'Could not generate preview')}, res.error?.code === 'INVALID_INPUT' ? overflowHint :
            res.error?.code === 'NOT_AUTHORIZED'
              ? ${t('请确认全部前置仍有效且在订阅范围内。除接收会话自己发布的版本外，需勾选所有前置。', 'Check that all prerequisites are active and subscribed. Select all except versions published by the recipient.')}
              : res.error?.message || ${t('接收成员已变更，请刷新清单。', 'The recipient changed. Refresh the checklist.')});
          return;
        }
        receiver.preview = res.data;
        receiver.copied = false;
        renderWorkspace();
      });
      actionWrap.append(genBtn);
      const quickConfirmBtn = element('button', 'secondary-button', ${t('直接核实已收到（跳过预览）', 'Verify receipt directly (skip preview)')});
      quickConfirmBtn.id = 'btn-quick-confirm';
      quickConfirmBtn.type = 'button';
      quickConfirmBtn.disabled = selectedSeqs.size === 0;
      bindReceipt(quickConfirmBtn, page, receiver);
      actionWrap.append(quickConfirmBtn);
      listSec.append(actionWrap);
      collabMain.append(listSec);

      if (receiver.preview) renderPreviewCard(page, receiver);
    }

    function renderPreviewCard(page, receiver) {
      const preview = receiver.preview;
      const pSec = section(${t('受控交接预览', 'Handoff preview')}, preview.redactions > 0 ? ${t('已脱敏 ', 'Credentials redacted · ')} + preview.redactions + ${t(' 处凭证', '')} : ${t('不可信参考帧已包裹', 'Wrapped as untrusted reference')});
      const pBody = element('div', 'card-body');
      pBody.append(
        element('div', 'field-hint', ${t('目标：', 'Target · ')} + preview.targetName + ' (' + preview.targetRole + ') · ' + preview.targetAgent +
          ${t(' · 版本 r', ' · Revision r')} + preview.stateRevision + ' · ' + preview.byteLength + ' B'),
        element('pre', 'pre-box', preview.text)
      );
      if (typeof renderContextBudget === 'function') renderContextBudget(pBody, preview);
      const btnRow = element('div', 'btn-row');
      const copyBtn = element('button', 'primary-button', ${t('复制交接内容（', 'Copy handoff (')} + preview.seqs.length + ${t(' 项）', ')')});
      copyBtn.id = 'btn-copy-handoff';
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        if (!currentReceiver(page, receiver) || receiver.preview !== preview) return;
        copyBtn.disabled = true;
        const res = await sendCollab('collab.copy', { previewId: preview.previewId });
        if (!currentReceiver(page, receiver) || receiver.preview !== preview) return;
        copyBtn.disabled = false;
        if (!res.ok) {
          if (res.error?.code === 'PREVIEW_STALE') {
            receiver.preview = null;
            receiver.copied = false;
            setNotice('warn', ${t('预览已过期', 'Preview expired')}, res.error.message);
            renderWorkspace();
          } else {
            setNotice('error', ${t('复制失败', 'Could not copy')}, res.error?.message || '');
          }
          return;
        }
        receiver.copied = true;
        setNotice('ok', ${t('已复制，接收待确认', 'Copied. Receipt pending')}, ${t('复制不会自动记为已接收；将内容交给目标会话后，请独立点击「核实已收到」。', 'Paste into the target session. After confirming delivery, choose Verify receipt separately.')});
        renderWorkspace();
      });

      const confirmBtn = element('button', 'secondary-button', ${t('核实已收到（', 'Verify receipt (')} + preview.seqs.length + ${t(' 项）', ')')});
      confirmBtn.id = 'btn-confirm-receipt';
      confirmBtn.type = 'button';
      bindReceipt(confirmBtn, page, receiver, preview);
      btnRow.append(copyBtn, confirmBtn);
      pBody.append(btnRow);
      if (preview.approval && BINDABLE_AGENTS.has(preview.targetAgent)) renderApproval(page, receiver, preview, pBody);
      if (receiver.copied) {
        pBody.append(element('div', 'field-hint', ${t('状态：已复制到剪贴板，等待用户独立核实接收。', 'Copied to clipboard. Verify receipt separately.')}));
      }
      pSec.append(pBody);
      collabMain.append(pSec);
    }

    function revisionButton(id, label, action, style = 'secondary-button') {
      const button = element('button', style, label);
      button.id = id;
      button.type = 'button';
      button.addEventListener('click', () => {
        if (!button.disabled && button.isConnected) return action(button);
      });
      return button;
    }

    function revisionPager(id, cursors, next, load) {
      const nav = element('div', 'btn-row');
      if (cursors.length) nav.append(revisionButton('btn-prev-' + id, ${t('上一页', 'Previous page')}, () => load(cursors.slice(0, -1))));
      nav.append(element('span', 'field-hint', ${t('第 ', 'Page ')} + (cursors.length + 1) + ${t(' 页', '')}));
      if (next) nav.append(revisionButton('btn-next-' + id, ${t('下一页', 'Next page')}, () => load([...cursors, next])));
      return nav;
    }

    function leaveRevisionTimeline() {
      discardRevisionHistory();
      if (state.stack.length) return;
      setNotice('warn', ${t('协作时间线已失效', 'Timeline out of date')}, ${t('请在刷新后重新打开可见修订。', 'Refresh and reopen a visible revision.')});
      renderWorkspace();
      void refreshCollaboration();
    }

    async function loadTimelinePage(page, cursors, receiptSeq) {
      const { groupId, seq, version } = page;
      const key = receiptSeq ? 'receipts' : 'timeline';
      const first = !page.timeline;
      const part = { cursors, seq: receiptSeq };
      if (!receiptSeq) page.receipts = undefined;
      page[key] = part;
      if (!first) renderWorkspace(!receiptSeq);
      const cursor = cursors.at(-1);
      const options = { expectedStateRevision: version };
      const res = receiptSeq
        ? await sendCollab('collab.getRevisionReceipts', { groupId, seq: receiptSeq, ...(cursor && { after: cursor }) }, options)
        : await sendCollab('collab.getRevisionTimeline', { groupId, seq, ...(cursor && { beforeSeq: cursor }) }, options);
      if (page[key] !== part || groupId !== state.activeGroupId || !state.stack.some(entry => entry.page === page)) return;
      if (!res.ok || res.stateRevision !== version || state.stateRevision !== version || !res.data?.[key]) {
        return leaveRevisionTimeline();
      }
      part.data = res.data[key];
      if (state.stack.at(-1)?.page === page) {
        renderWorkspace();
        if (receiptSeq) document.getElementById('timeline-receipts-' + receiptSeq)?.focus();
      }
    }

    function revisionSessionLabel(member) {
      return member.name + ' #' + shortId(member.sessionId) + ' · ' + member.agent;
    }

    function renderTimelineReceipts(row, page, seq) {
      const { data, cursors } = page.receipts;
      if (!data) return row.append(element('div', 'field-hint', ${t('正在读取回执…', 'Loading receipts…')}));
      for (const item of data.items) {
        const receipt = element('div', 'static-row');
        receipt.append(
          element('div', 'row-title', revisionSessionLabel(item)),
          element('div', 'row-sub', receiptSourceLabel(item.source) + ' · ' + formatTime(item.receivedAtMs, true))
        );
        row.append(receipt);
      }
      if (cursors.length || data.nextCursor) row.append(revisionPager('timeline-receipts', cursors, data.nextCursor,
        next => loadTimelinePage(page, next, seq)));
    }

    function renderRevisionTimelinePage(page, focusHeading) {
      if (page.version !== state.stateRevision || page.groupId !== state.activeGroupId) return leaveRevisionTimeline();
      collabMain.append(pageHeader(${t('协作时间线', 'Collaboration timeline')}, focusHeading));
      if (!page.timeline?.data) {
        collabMain.append(element('div', 'loading', ${t('正在读取修订记录…', 'Loading revision history…')}));
        if (!page.timeline) void loadTimelinePage(page, []);
        return;
      }
      const { data, cursors } = page.timeline;
      const list = section(${t('从 v', 'Trace from v')} + page.seq + ${t(' 追踪', '')}, ${t('由新到旧', 'Newest first')});
      const hint = element('div', 'card-body');
      hint.append(element('div', 'field-hint', ${t('仅显示当前仍在组内并订阅对应主题的会话。回执仅确认接收，适配和测试需另行核实。', 'Only current group members subscribed to this topic are shown. Receipts confirm delivery only. Check implementation and tests separately.')}));
      list.append(hint);
      for (const item of data.items) {
        const { seq } = item;
        const row = element('div', 'static-row');
        const head = element('div', 'row-head');
        head.append(element('span', 'row-title', 'v' + seq + ' · ' + item.title),
          element('span', 'tag', revisionStatusLabel(item.status)));
        row.append(head, element('div', 'row-sub', ${t('发布 · ', 'Published · ')} + formatTime(item.publishedAtMs, true) +
          (item.baseSeq ? ${t(' · 替代 v', ' · Replaced v')} + item.baseSeq : '')));
        if (item.source) row.append(element('div', 'row-sub timeline-source', ${t('来源会话 · ', 'Source session · ')} + revisionSessionLabel(item.source)));
        if (item.status === 'withdrawn') row.append(element('div', 'row-sub', ${t('撤回 · ', 'Withdrawn · ')} + formatTime(item.withdrawnAtMs, true)));
        const actions = element('div', 'btn-row');
        const expanded = page.receipts?.seq === seq;
        const toggle = revisionButton('timeline-receipts-' + seq, (expanded ? ${t('收起回执', 'Hide receipts')} : ${t('回执', 'Receipts')}) + ' ' + item.receiptCount, button => {
          if (!expanded) return loadTimelinePage(page, [], seq);
          page.receipts = undefined;
          renderWorkspace();
          document.getElementById(button.id)?.focus();
        });
        toggle.disabled = !item.receiptCount || (expanded && !page.receipts.data);
        toggle.setAttribute('aria-expanded', String(expanded));
        actions.append(toggle, revisionButton('timeline-revision-' + seq, ${t('查看 v', 'View v')} + seq,
          button => openRevisionDetail(page.groupId, seq, button), 'link-button'));
        row.append(actions);
        if (expanded) renderTimelineReceipts(row, page, seq);
        list.append(row);
      }
      if (cursors.length || data.nextBeforeSeq) {
        const nav = element('div', 'card-body');
        nav.append(revisionPager('timeline', cursors, data.nextBeforeSeq, next => loadTimelinePage(page, next)));
        list.append(nav);
      }
      collabMain.append(list);
    }

    function revisionAccessLost(res) {
      return !res.ok && ['CONFLICT', 'REVISION_CONFLICT', 'NOT_FOUND', 'NOT_AUTHORIZED', 'INVALID_VIEW',
        'UNTRUSTED', 'PROJECT_MISMATCH'].includes(res.error?.code);
    }

    async function openRevisionDetail(groupId, seq, triggerEl) {
      const origin = state.stack.at(-1)?.page;
      if (triggerEl?.disabled) return;
      const search = state.revisionSearch;
      if (search && (search.version !== state.stateRevision || search.groupId !== groupId)) return invalidateRevisionSearch();
      const opening = {};
      if (search) search.opening = opening;
      if (origin?.kind === 'pending') origin.opening = opening;
      if (triggerEl) triggerEl.disabled = true;
      const version = search?.version ?? origin?.version ?? origin?.receiver?.revision ?? origin?.inboxRevision ??
        (state.tab === 'memory' ? state.revisionsVersion : state.overviewRevision) ?? state.stateRevision;
      const res = await sendCollab('collab.getRevision', { groupId, seq }, { expectedStateRevision: version });
      if (triggerEl) triggerEl.disabled = false;
      if (groupId !== state.activeGroupId || state.stack.at(-1)?.page !== origin || (triggerEl && !triggerEl.isConnected)) return;
      if (state.revisionSearch !== search || (search && search.opening !== opening)) return;
      const revision = res.data?.revision;
      const valid = res.ok && revision?.groupId === groupId && revision.seq === seq &&
        res.stateRevision === version && version >= state.stateRevision;
      if (search && (!valid || !revision.body || res.stateRevision !== search.version || state.stateRevision !== search.version)) {
        return invalidateRevisionSearch();
      }
      if (origin?.kind === 'pending') {
        if (origin.opening !== opening) return;
        if (!valid || revision.status !== 'active' || res.stateRevision !== origin.version) {
          if (revisionAccessLost(res)) clearRevisions();
          return invalidatePending(origin, res.error?.code === 'CONFLICT' || (res.ok && res.stateRevision !== origin.version));
        }
      }
      if (origin?.kind === 'revisionTimeline' && (!valid || !revision.body || res.stateRevision !== origin.version)) {
        return leaveRevisionTimeline();
      }
      if (origin?.kind === 'revisionInsights' && (!valid || !revision.body || res.stateRevision !== origin.version)) {
        return leaveRevisionInsights(origin);
      }
      if (!valid) {
        if (res.ok || revisionAccessLost(res)) return invalidateRevisionSearch(${t('修订已变化或无法查看', 'Revision changed or is unavailable')});
        setNotice('error', ${t('读取修订详情失败', 'Could not load revision details')}, res.error?.message || '');
        return;
      }
      state.stateRevision = res.stateRevision;
      pushPage({ kind: 'revisionDetail', revision, version: res.stateRevision,
        cursors: [], confirmAction: null }, triggerEl);
    }

    async function loadDeliveryPage(page, cursors, version = page.version) {
      const { groupId, seq } = page.revision;
      const after = cursors.at(-1);
      const request = {};
      page.loadingRequest = request;
      const res = await sendCollab('collab.getRevision', { groupId, seq, ...(after && { after }) },
        { expectedStateRevision: version });
      if (page.loadingRequest !== request || !state.stack.some(entry => entry.page === page)) return;
      const next = res.data?.revision;
      if (!res.ok) {
        if (revisionAccessLost(res) || !page.revision.status || state.revisionSearch) {
          return invalidateRevisionSearch(${t('修订已变化或无法查看', 'Revision changed or is unavailable')});
        }
        setNotice('error', ${t('读取接收明细失败', 'Could not load receipt details')}, res.error?.message || ${t('请重新打开修订。', 'Reopen the revision.')});
        return;
      }
      if (next?.groupId !== groupId || next.seq !== seq || res.stateRevision < state.stateRevision ||
          (page.revision.body && !next.body) || (res.stateRevision !== version &&
            (!after || state.revisionSearch || res.stateRevision < version))) {
        return invalidateRevisionSearch(${t('修订已变化或无法查看', 'Revision changed or is unavailable')});
      }
      if (res.stateRevision !== page.version) {
        page.confirmAction = null;
        if (after) {
          setNotice('warn', ${t('接收明细已更新', 'Receipt details updated')}, ${t('已返回首页，请重新核对。', 'Returned to the first page. Check the details again.')});
          return loadDeliveryPage(page, [], res.stateRevision);
        }
      }
      page.cursors = cursors;
      state.stateRevision = Math.max(state.stateRevision, res.stateRevision);
      page.version = res.stateRevision;
      page.revision = next;
      if (state.stack.at(-1)?.page === page) renderWorkspace();
    }

    function renderRevisionDetailPage(page, focusHeading) {
      const rev = page.revision;
      if (!rev.status && page.loadingRequest) {
        collabMain.append(pageHeader(${t('正在更新修订详情…', 'Updating revision details…')}, focusHeading));
        return;
      }
      collabMain.append(pageHeader('v' + rev.seq + ' · ' + rev.title, focusHeading));

      const card = element('section', 'card');
      const body = element('div', 'card-body');
      const tags = element('div', 'btn-row');
      tags.append(
        element('span', 'tag', revisionStatusLabel(rev.status)),
        element('span', 'tag' + (rev.risk === 'critical' ? ' critical' : ''), rev.risk === 'critical' ? ${t('关键变更', 'Critical change')} : ${t('普通更新', 'Regular update')}),
        element('span', 'tag', topicLabel(rev.topic))
      );
      body.append(
        tags,
        element('div', 'field-hint', ${t('业务键：', 'Business key · ')} + rev.subject + (rev.baseSeq ? ${t(' · 替代 v', ' · Replaced v')} + rev.baseSeq : '') + ${t(' · 发布于 ', ' · Published ')} + formatTime(rev.publishedAtMs)),
        ...(rev.requiresSeqs?.length ? [element('div', 'field-hint', ${t('前置修订 ', 'Prerequisites ')} + prerequisiteLabel(rev))] : []),
        ...(rev.unavailableLinks === true ? [element('div', 'banner warn', unavailableLinksHint)] : []),
        element('pre', 'pre-box', rev.body || ${t('（正文已清除）', '(Body erased)')})
      );

      const actions = element('div', 'btn-row');
      if (rev.body) {
        const open = button => {
          if (state.stack.at(-1)?.page !== page || page.revision !== rev || page.saving) return;
          if (hasDraft()) return requestNavigation(() => open(button));
          page.confirmAction = null;
          page.loadingRequest = undefined;
          if (state.stack.at(-2)?.page.kind === 'revisionTimeline') return popPage();
          pushPage({ kind: 'revisionTimeline', groupId: rev.groupId, seq: rev.seq, version: page.version }, button);
        };
        actions.append(revisionButton('btn-revision-timeline', ${t('协作时间线', 'Collaboration timeline')}, open));
        if (typeof revisionInsightActions === 'function') revisionInsightActions(actions, page);
        actions.append(revisionButton('btn-revision-labels', ${t('分类、标签与收藏', 'Category, tags and favorite')}, button => openRevisionLabels(page, button)));
      }
      if (rev.status !== 'active' && rev.activeHeadSeq) {
        const jumpBtn = element('button', 'primary-button', ${t('查看现行版本 v', 'View active version v')} + rev.activeHeadSeq);
        jumpBtn.id = 'btn-jump-active-head';
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => openRevisionDetail(rev.groupId, rev.activeHeadSeq, jumpBtn));
        actions.append(jumpBtn);
      }
      if (rev.status === 'active') {
        if (rev.handoffOverflow) body.append(element('div', 'banner warn', overflowHint));
        const replaceBtn = element('button', 'primary-button', ${t('替代为新版本', 'Replace with new version')});
        replaceBtn.type = 'button';
        replaceBtn.addEventListener('click', () => {
          if (!replaceBtn.isConnected || page.saving || page.revision !== rev || state.stack.at(-1)?.page !== page) return;
          page.loadingRequest = undefined;
          page.confirmAction = null;
          pushPage({ kind: 'publish', groupId: rev.groupId, baseSeq: rev.seq, version: page.version,
            lockedBaseSeq: true, unavailableLinks: rev.unavailableLinks, initialDraft: publishDraft(rev) }, replaceBtn);
        });
        actions.append(replaceBtn);

        const withdrawBtn = element('button', 'secondary-button', ${t('撤回修订', 'Withdraw revision')});
        withdrawBtn.type = 'button';
        withdrawBtn.addEventListener('click', () => { page.confirmAction = 'withdraw'; renderWorkspace(); });
        actions.append(withdrawBtn);
      }

      const deleteBtn = element('button', 'secondary-button danger', ${t('清除正文', 'Erase body')});
      deleteBtn.id = 'btn-delete-revision';
      deleteBtn.type = 'button';
      deleteBtn.addEventListener('click', () => { page.confirmAction = 'delete'; renderWorkspace(); });
      actions.append(deleteBtn);
      body.append(actions);

      if (page.confirmAction) {
        const isDelete = page.confirmAction === 'delete';
        const warn = element('div', 'banner warn');
        warn.append(
          element('div', 'banner-title', isDelete ? ${t('确认清除此版本正文？', 'Erase this version’s body?')} : ${t('确认撤回此修订？', 'Withdraw this revision?')}),
          element('div', undefined, isDelete
            ? ${t('清除后标题、业务键和正文会替换为墓碑且不可恢复；Extensor 无法抹除用户已经复制或外部工具已接收的内容。', 'Erasing permanently replaces the title, business key and text with placeholders. Extensor cannot erase copies or content already received by external tools.')}
            : ${t('撤回后该修订停止分发且不会自动复活旧版本；Extensor 无法抹除用户已经复制或外部工具已接收的内容。', 'Withdrawal stops delivery and leaves older versions inactive. Extensor cannot erase copies or content already received by external tools.')})
        );
        const row = element('div', 'btn-row');
        const okBtn = element('button', 'secondary-button danger', isDelete ? ${t('确认清除', 'Confirm erasure')} : ${t('确认撤回', 'Confirm withdrawal')});
        okBtn.id = 'btn-confirm-revision-action';
        okBtn.type = 'button';
        okBtn.addEventListener('click', async () => {
          if (page.saving || !okBtn.isConnected || state.stack.at(-1)?.page !== page || page.revision !== rev ||
              page.confirmAction !== (isDelete ? 'delete' : 'withdraw')) return;
          page.saving = okBtn.disabled = true;
          const res = await sendCollab(isDelete ? 'collab.deleteContent' : 'collab.withdraw', {
            groupId: rev.groupId,
            seq: rev.seq
          }, { expectedStateRevision: page.version });
          page.saving = okBtn.disabled = false;
          const current = state.stack.at(-1)?.page === page && page.revision === rev;
          if ((state.revisionSearch && res.ok && !current) || (revisionAccessLost(res) &&
              state.stack.some(entry => entry.page === page))) return invalidateRevisionSearch(${t('修订已变化或无法查看', 'Revision changed or is unavailable')});
          if (!current) return;
          if (!res.ok) {
            setNotice('error', ${t('操作失败', 'Action failed')}, res.error?.message || '');
            return;
          }
          state.stack = [];
          discardRevisionHistory();
          setNotice('ok', isDelete ? ${t('已清除正文', 'Body erased')} : ${t('已撤回修订', 'Revision withdrawn')}, 'v' + rev.seq + ${t(' 已停止分发。', ' is no longer distributed.')});
          renderWorkspace();
          await refreshCollaboration({ groupId: rev.groupId });
        });
        const cancelBtn = element('button', 'secondary-button', ${t('取消', 'Cancel')});
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => { page.confirmAction = null; renderWorkspace(); });
        row.append(okBtn, cancelBtn);
        warn.append(row);
        body.append(warn);
      }

      card.append(body);
      collabMain.append(card);

      if (rev.status === 'active' && Array.isArray(rev.deliveries)) {
        const counts = rev.deliveryCounts;
        const delSec = section(${t('成员接收明细', 'Member receipts')}, counts.received + ' / ' + counts.total + ${t(' 已接收', ' received')} +
        (counts.blocked ? ${t(' · 前置失效 ', ' · Invalid prerequisite ')} + counts.blocked : ''));
        const list = element('div', 'row-list');
        if (rev.deliveries.length === 0) {
          const note = element('div', 'card-body');
          note.append(element('div', 'field-hint', ${t('当前没有订阅此主题的其他活跃成员。', 'No other active group members subscribe to this topic.')}));
          list.append(note);
        } else {
          for (const item of rev.deliveries) {
            const row = element('div', 'static-row');
            const head = element('div', 'row-head');
            head.append(
              element('span', 'row-title', revisionSessionLabel(item)),
              element('span', 'tag' + (item.state === 'received' ? ' ok' : item.state === 'paused' ? '' : ' critical'), inboxStateLabel(item))
            );
            const sub = element('div', 'row-sub');
            sub.append(
              element('span', undefined, item.role + (item.receivedAtMs ? ' · ' + formatTime(item.receivedAtMs) : '')),
              (() => {
                if (item.state === 'received' || item.state === 'paused' || item.state === 'blocked') return element('span', undefined, '');
                const handoffBtn = element('button', 'link-button', ${t('去交接 →', 'Hand off →')});
                handoffBtn.type = 'button';
                handoffBtn.addEventListener('click', () => openMemberChecklist(rev.groupId, item, handoffBtn));
                return handoffBtn;
              })()
            );
            row.append(head, sub);
            list.append(row);
          }
        }
        delSec.append(list);
        if (page.cursors.length || rev.nextDeliveryCursor) {
          delSec.append(revisionPager('deliveries', page.cursors, rev.nextDeliveryCursor,
            cursors => loadDeliveryPage(page, cursors)));
        }
        collabMain.append(delSec);
      }
    }
`);

export const COLLAB_HANDOFF_PAGES_SCRIPT = /* @__PURE__ */ collabHandoffPagesScript();
