import { settingHelp } from './settings-layout.js';

const SUBMODES = [
    ['canon', '还原原作', '追求还原原作', '守住原作脉络与未来节点，在事件的留白处铺展可亲历的日常与伏笔。'],
    ['semi', '半还原', '半还原原作', '以原作作骨、本局作肉；条件改变时顺着人物底色演化出新的分支。'],
    ['sandbox', '沙盒', '自由沙盒', '卸下主线轨道，保留原作的人物、风土与规则，让故事随选择自由生长。'],
];

const SUBMODE_BY_KEY = Object.fromEntries(SUBMODES.map(([key, short, full, hint]) => [key, { key, short, full, hint }]));

const PHASE_LABELS = {
    interlude: ['卷间休整', '距离下一段原作风波尚有余暇'],
    approaching: ['山雨欲来', '下一段原作节点正悄然酝酿'],
    canon_window: ['原典窗口', '已有条件满足的原作节点可供开启'],
};

const PACE_OPTIONS = [
    ['relaxed', '舒缓 · 多些日常与相处'],
    ['balanced', '均衡 · 兼顾日常与伏笔'],
    ['brisk', '紧凑 · 更快靠近节点'],
];

function safeText(value, fallback = '') {
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function formatAnchor(view, s) {
    const label = safeText(view?.anchorLabel || view?.cursorLabel);
    if (label) return label;
    const order = Number.isFinite(view?.cursorOrder)
        ? view.cursorOrder
        : Number.isFinite(s?.lorecodexState?.canonCursorOrder)
            ? s.lorecodexState.canonCursorOrder
            : null;
    if (order === null) return '';
    return `第 ${order} 章`;
}

function derivePhase(view, s) {
    const raw = view?.phase || s?.lorecodexState?.phase || 'interlude';
    return PHASE_LABELS[raw] ? raw : 'interlude';
}

function fallbackView(s) {
    const st = s?.lorecodexState;
    if (!st?.corpusId) {
        return {
            status: 'missing',
            tier: 0,
            bookTitle: '',
            anchorLabel: '',
            phase: 'interlude',
            chapters: [],
            divergenceCount: 0,
            hasEmbeddedWB: false,
            baselineOrder: s?.lorecodexBaselineOrder ?? null,
            cursorOrder: null,
        };
    }
    return {
        status: 'ready',
        tier: 2,
        bookTitle: safeText(st.corpusName, '原作书库'),
        anchorLabel: Number.isFinite(st.canonCursorOrder) ? `第 ${st.canonCursorOrder} 章` : '',
        phase: st.phase || 'interlude',
        chapters: [],
        divergenceCount: Array.isArray(st.divergenceNotes) ? st.divergenceNotes.length : 0,
        hasEmbeddedWB: false,
        baselineOrder: s?.lorecodexBaselineOrder ?? null,
        cursorOrder: st.canonCursorOrder ?? null,
    };
}

function normalizeStatusView(raw, s) {
    if (!raw || typeof raw !== 'object') return fallbackView(s);
    const probeTier = raw.probe?.tier;
    const tier = Number.isFinite(raw.tier)
        ? raw.tier
        : probeTier === 'v2' ? 2 : probeTier === 'v1' ? 1 : 0;
    const optedOut = Boolean(raw.optedOut ?? probeTier === 'opted_out');
    const bookTitle = safeText(raw.bookTitle || raw.corpusName || raw.probe?.corpusName);
    const bound = raw.bound !== undefined
        ? Boolean(raw.bound)
        : Boolean(raw.hasBook || raw.corpusId || raw.probe?.corpusId || bookTitle);
    let status = raw.status;
    if (!status) {
        if (optedOut) status = 'opted_out';
        else if (tier >= 2) status = bound ? 'ready' : 'unbound';
        else if (tier === 1) status = bound ? 'v1' : 'unbound';
        else status = 'missing';
    }
    return {
        status,
        tier,
        optedOut,
        bound,
        bookTitle,
        corpusId: safeText(raw.corpusId || raw.probe?.corpusId),
        anchorLabel: safeText(raw.anchorLabel || raw.cursorLabel),
        currentArcTitle: safeText(raw.currentArcTitle),
        phase: PHASE_LABELS[raw.phase] ? raw.phase : (s?.lorecodexState?.phase || 'interlude'),
        chapters: Array.isArray(raw.chapters) ? raw.chapters : [],
        divergenceCount: Number.isFinite(raw.divergenceCount)
            ? raw.divergenceCount
            : (Array.isArray(s?.lorecodexState?.divergenceNotes) ? s.lorecodexState.divergenceNotes.length : 0),
        hasEmbeddedWB: Boolean(raw.hasEmbeddedWB),
        baselineOrder: raw.baselineOrder ?? s?.lorecodexBaselineOrder ?? null,
        cursorOrder: Number.isFinite(raw.cursorOrder) ? raw.cursorOrder : (s?.lorecodexState?.canonCursorOrder ?? null),
        activeEpisode: Boolean(raw.activeEpisode || s?.lorecodexEpisode),
        baselineMode: safeText(raw.baselineMode),
        liveActivity: safeText(raw.liveActivity),
        librarianStatus: safeText(raw.librarianStatus),
        librarianEnabled: raw.librarianEnabled !== undefined ? raw.librarianEnabled !== false : (s?.lorecodexLibrarian !== false),
    };
}

function chapterOptionLabel(chapter) {
    if (!chapter || typeof chapter !== 'object') return '';
    const title = safeText(chapter.title || chapter.label);
    const order = Number.isFinite(chapter.order) ? chapter.order : null;
    if (title && order !== null) return `第 ${order} 章 · ${title}`;
    return title || (order !== null ? `第 ${order} 章` : '');
}

export function mountLorecodexUI(host, director, context) {
    if (!host) return { refresh() {}, dispose() {} };
    const doc = host.ownerDocument;
    const win = doc?.defaultView || globalThis.window;

    host.innerHTML = `<h3>典籍 · 原作演绎</h3><div class="red-settings-content">
      <div class="red-index-summary" data-lorecodex="binding-card">
        <strong data-lorecodex="book-title">尚未绑定原作书库</strong>
        <span data-lorecodex="anchor-status" role="status" aria-live="polite">请先在原作书库插件中选择并绑定一本书。</span>
        <small data-lorecodex="phase-note" hidden></small>
        <div class="red-actions" data-lorecodex="binding-actions">
          <button type="button" class="menu_button" data-lorecodex-action="sync">刷新书库状态</button>
          <button type="button" class="menu_button" data-lorecodex-action="end" hidden>结束当前事件</button>
        </div>
      </div>
      <div class="red-setting-field">
        <span class="red-field-label">演绎方式</span>
        <div class="red-segments" role="group" aria-label="典籍演绎方式">
          ${SUBMODES.map(([key, short, full]) => `<button type="button" data-lorecodex-submode="${key}" aria-label="${full}" aria-pressed="${key === 'semi'}">${short}</button>`).join('')}
        </div>
        <p class="red-generation-note" data-lorecodex="submode-hint">${SUBMODE_BY_KEY.semi.hint}</p>
      </div>
      <div class="red-level-panel" data-lorecodex="sandbox-options" inert>
        <div>
          <label class="red-column">沙盒起跑点
            <select class="text_pole" data-lorecodex-field="baselineMode">
              <option value="current">从当前聊天进度开始</option>
              <option value="start">从原作开篇前夕开始</option>
              <option value="custom">指定停驻的章节位置…</option>
            </select>
          </label>
          <label class="red-column" data-lorecodex="baseline-custom-wrap" hidden>停驻章节
            <select class="text_pole" data-lorecodex-field="baselineOrder"></select>
          </label>
          <p class="red-generation-note">起跑点之前视作既定历史，之后不再受原作主线约束。</p>
        </div>
      </div>
      <div class="red-setting-row">
        <label><input type="checkbox" data-setting="lorecodexLibrarian"> 启用司书深度检索</label>
        ${settingHelp('司书深度检索', '<p>每次准备候选事件池时，请书库司书翻阅原著定位相关原文、章纲与人物细节。若检索耗时较长，可随时取消或关闭此项改用快速本地采样。</p>')}
      </div>
      <div class="red-setting-row">
        <label><input type="checkbox" data-setting="lorecodexManual"> 取消自动投掷</label>
        ${settingHelp('典籍自动投掷', '<p>默认在当前事件收尾后自动准备下一段。勾选后等待你再次投掷；手动结束后也会停下。</p>')}
      </div>
      <details class="red-category" data-lorecodex="calibrate-drawer">
        <summary>章节锚点与节奏微调</summary>
        <div class="red-settings-content">
          <label class="red-column">当前阅读进度（仅作用于本聊天）
            <select class="text_pole" data-lorecodex-field="canonCursor"></select>
          </label>
          <p class="red-generation-note" data-lorecodex="calibrate-hint">初月独立记录本聊天的进度，不会改动其他存档或书库全局设置。</p>
          <label class="red-column">卷间留白节奏
            <select class="text_pole" data-lorecodex-field="interludePace">
              ${PACE_OPTIONS.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
            </select>
          </label>
          <div class="red-actions">
            <button type="button" class="menu_button" data-lorecodex-action="resync-cursor">按近期正文重新定位</button>
            <button type="button" class="menu_button" data-lorecodex-action="clear-divergence" hidden>整理偏移记忆</button>
          </div>
        </div>
        <p role="status" data-lorecodex="calibrate-status"></p>
      </details>
      ${settingHelp('典籍模式', '<p>初月只读取已绑定的外置原作书库，不会改动书库设置。严守未至章节的秘密，并在事件之间的留白处铺展日常与伏笔。</p><p>切换至「还原原作 / 半还原 / 沙盒」时会保留本局已记录的进度与偏移。</p>')}
    </div>`;

    const el = name => host.querySelector(`[data-lorecodex="${name}"]`);
    const field = name => host.querySelector(`[data-lorecodex-field="${name}"]`);
    const actionBtn = name => host.querySelector(`[data-lorecodex-action="${name}"]`);

    const bookTitle = el('book-title');
    const anchorStatus = el('anchor-status');
    const phaseNote = el('phase-note');
    const submodeHint = el('submode-hint');
    const sandboxPanel = el('sandbox-options');
    const baselineCustomWrap = el('baseline-custom-wrap');
    const calibrateStatus = el('calibrate-status');

    const baselineModeSelect = field('baselineMode');
    const baselineOrderSelect = field('baselineOrder');
    const cursorSelect = field('canonCursor');
    const paceSelect = field('interludePace');

    const syncBtn = actionBtn('sync');
    const endBtn = actionBtn('end');
    const resyncBtn = actionBtn('resync-cursor');
    const clearDivBtn = actionBtn('clear-divergence');

    let lastNotice = '';
    let lastOwner = null;
    let lastChaptersKey = '';
    let localBaselineMode = 'current';
    let lastView = null;
    let disposed = false;
    const autoSyncKeys = new Set();

    function setNotice(text = '') {
        lastNotice = text;
        calibrateStatus.textContent = text;
    }

    function readView(ctx, s) {
        try {
            const raw = director?.lorecodex?.getStatusView?.(ctx, s);
            return normalizeStatusView(raw, s);
        } catch {
            return normalizeStatusView(null, s);
        }
    }

    function populateChapterSelect(select, chapters, selectedOrder, allowEmptyLabel) {
        const currentValue = selectedOrder === null || selectedOrder === undefined ? '' : String(selectedOrder);
        select.replaceChildren();
        if (!chapters.length) {
            const option = doc.createElement('option');
            option.value = currentValue;
            option.textContent = currentValue ? `第 ${currentValue} 章` : allowEmptyLabel;
            select.append(option);
            return;
        }
        if (allowEmptyLabel) {
            const empty = doc.createElement('option');
            empty.value = '';
            empty.textContent = allowEmptyLabel;
            select.append(empty);
        }
        let matched = false;
        for (const chapter of chapters) {
            const order = Number.isFinite(chapter?.order) ? String(chapter.order) : '';
            if (!order) continue;
            const option = doc.createElement('option');
            option.value = order;
            option.textContent = chapterOptionLabel(chapter);
            if (order === currentValue) {
                option.selected = true;
                matched = true;
            }
            select.append(option);
        }
        if (currentValue && !matched) {
            const fallback = doc.createElement('option');
            fallback.value = currentValue;
            fallback.textContent = `第 ${currentValue} 章`;
            fallback.selected = true;
            select.append(fallback);
        }
    }

    function inferBaselineMode(s, view) {
        if (view?.baselineMode && ['current', 'start', 'custom'].includes(view.baselineMode)) return view.baselineMode;
        const base = s?.lorecodexBaselineOrder;
        if (base === null || base === undefined) return localBaselineMode || 'current';
        if (base === 0) return 'start';
        return localBaselineMode === 'custom' ? 'custom' : 'current';
    }

    function refresh(chat, s) {
        if (disposed) return;
        const state = chat || s;
        const owner = state?.owner || null;
        if (owner !== lastOwner) {
            lastOwner = owner;
            localBaselineMode = 'current';
            setNotice('');
        }
        const ctx = context?.() || {};
        const view = readView(ctx, state);
        lastView = view;

        const busy = Boolean(director?.busy || director?.fill || director?.discussion?.chatTask);
        const phase = derivePhase(view, state);
        const [phaseLabel, phaseTip] = PHASE_LABELS[phase];
        const anchor = formatAnchor(view, state);
        const ready = view.status === 'ready';
        const degraded = view.status === 'v1';
        const optedOut = view.status === 'opted_out';
        const unbound = view.status === 'unbound' || optedOut;
        const missing = view.status === 'missing';

        // Single binding card (warm hairline tone, zero duplicate box or red alerts).
        const hasEpisode = Boolean(chat?.lorecodexEpisode || view.activeEpisode);
        if (ready) {
            bookTitle.textContent = view.bookTitle ? `《${view.bookTitle}》` : '已连接原作书库';
            anchorStatus.textContent = ['当前锚点', anchor || '正在等待定位', phaseLabel].join(' · ');
            const notes = [phaseTip];
            if (view.divergenceCount > 0) notes.push(`本局已偏移 ${view.divergenceCount} 处`);
            if (view.hasEmbeddedWB) notes.push('主参考外置书库，世界书仅补缺');
            if (view.liveActivity) notes.push(view.liveActivity);
            else if (view.librarianStatus) notes.push(view.librarianStatus);
            phaseNote.textContent = notes.join(' · ');
            phaseNote.hidden = false;
            if (syncBtn) syncBtn.textContent = '刷新书库状态';
            endBtn.hidden = !hasEpisode;
        } else if (degraded) {
            bookTitle.textContent = view.bookTitle ? `《${view.bookTitle}》 · 基础连接` : '原作书库 · 基础连接';
            anchorStatus.textContent = '当前书库版本较旧，仅支持基础检索；仍可正常进行卷间演绎。';
            phaseNote.textContent = view.hasEmbeddedWB ? '主参考外置书库，世界书仅补缺' : '';
            phaseNote.hidden = !phaseNote.textContent;
            if (syncBtn) syncBtn.textContent = '刷新书库状态';
            endBtn.hidden = !hasEpisode;
        } else if (unbound) {
            bookTitle.textContent = optedOut ? '已停用外置书库连接' : '尚未绑定原作书库';
            anchorStatus.textContent = optedOut
                ? '当前书库插件处于停用状态。'
                : '请先在原作书库插件中选择并绑定一本书。';
            phaseNote.textContent = optedOut
                ? '在书库插件中重新选择一本书后，点击下方「重新检测书库」。'
                : '在书库插件中绑定一本书后，点击下方「重新检测书库」即可启用。';
            phaseNote.hidden = false;
            if (syncBtn) syncBtn.textContent = '重新检测书库';
            endBtn.hidden = true;
        } else {
            bookTitle.textContent = '未检测到外置书库';
            anchorStatus.textContent = '当前环境未启用外置原作书库扩展。';
            phaseNote.textContent = '你可以先切换到「微澜 / 变奏 / 命轨 / 黄昏」继续游玩，或启用扩展后重新检测。';
            phaseNote.hidden = false;
            if (syncBtn) syncBtn.textContent = '重新检测书库';
            endBtn.hidden = true;
        }

        // Submode segmented control.
        const subMode = SUBMODE_BY_KEY[state?.lorecodexSubMode] ? state.lorecodexSubMode : 'semi';
        for (const btn of host.querySelectorAll('[data-lorecodex-submode]')) {
            const active = btn.dataset.lorecodexSubmode === subMode;
            btn.setAttribute('aria-pressed', String(active));
            btn.disabled = !state || busy;
        }
        submodeHint.textContent = SUBMODE_BY_KEY[subMode].hint;

        // Sandbox baseline panel.
        const isSandbox = subMode === 'sandbox';
        sandboxPanel.inert = !isSandbox;
        localBaselineMode = inferBaselineMode(state, view);
        if (doc.activeElement !== baselineModeSelect) baselineModeSelect.value = localBaselineMode;
        baselineModeSelect.disabled = !chat || busy || missing || unbound;
        baselineCustomWrap.hidden = !isSandbox || localBaselineMode !== 'custom';

        // Chapter selects & pace.
        const chaptersKey = JSON.stringify([view.bookTitle, view.chapters.map(c => [c?.order, c?.title])]);
        if (chaptersKey !== lastChaptersKey) {
            lastChaptersKey = chaptersKey;
            populateChapterSelect(cursorSelect, view.chapters, view.cursorOrder, '自动跟随近期正文');
            populateChapterSelect(baselineOrderSelect, view.chapters, state?.lorecodexBaselineOrder ?? view.cursorOrder, '选择停驻章节');
        } else {
            if (doc.activeElement !== cursorSelect && view.cursorOrder !== null && view.cursorOrder !== undefined) {
                cursorSelect.value = String(view.cursorOrder);
            }
            if (doc.activeElement !== baselineOrderSelect && state?.lorecodexBaselineOrder !== null && state?.lorecodexBaselineOrder !== undefined) {
                baselineOrderSelect.value = String(state.lorecodexBaselineOrder);
            }
        }
        cursorSelect.disabled = !chat || busy || !ready || isSandbox;
        baselineOrderSelect.disabled = !chat || busy || !ready;

        const pace = ['relaxed', 'balanced', 'brisk'].includes(state?.lorecodexInterludePace)
            ? state.lorecodexInterludePace
            : 'balanced';
        if (doc.activeElement !== paceSelect) paceSelect.value = pace;
        paceSelect.disabled = !state || busy;

        // Action buttons (never use [data-action], so ui.js:204 never locks them out).
        if (syncBtn) syncBtn.disabled = busy;
        endBtn.disabled = !chat || busy || !hasEpisode;
        resyncBtn.disabled = !chat || busy || !ready || isSandbox;
        clearDivBtn.hidden = view.divergenceCount <= 0;
        clearDivBtn.disabled = !chat || busy || view.divergenceCount <= 0;

        if (lastNotice) calibrateStatus.textContent = lastNotice;

        // Zero-click non-blocking sync & chapter prewarm when v2 is ready without cached chapters.
        if (state?.lorecodexMode && view.tier >= 2 && !view.optedOut && (!view.chapters.length || !state?.lorecodexState?.corpusId)) {
            if (typeof director?.lorecodex?.maybeAutoSync === 'function') {
                const task = director.lorecodex.maybeAutoSync(ctx, state);
                if (task && typeof task.finally === 'function') task.finally(safeRefresh);
            } else if (typeof director?.lorecodex?.syncBinding === 'function' && !autoSyncKeys.has(`${owner || 'default'}|${view.corpusId || 'none'}`)) {
                autoSyncKeys.add(`${owner || 'default'}|${view.corpusId || 'none'}`);
                void Promise.resolve(director.lorecodex.syncBinding(ctx, state, { manual: false })).finally(safeRefresh);
            }
        }
    }

    function safeRefresh() {
        if (disposed) return;
        const chat = director?.viewState?.();
        const s = chat || director?.settingsState?.();
        refresh(chat, s);
    }

    async function runAction(action) {
        if (disposed || director?.busy || director?.fill) return;
        const ctx = context?.() || {};
        const s = director?.state?.(ctx) || director?.viewState?.();
        try {
            if (action === 'sync') {
                await director?.lorecodex?.syncBinding?.(ctx, s, { manual: true });
                const next = readView(ctx, s);
                setNotice(next.status === 'ready'
                    ? `已连接《${next.bookTitle || '原作书库'}》。`
                    : next.status === 'v1'
                        ? `已建立基础连接：${next.bookTitle ? `《${next.bookTitle}》` : '原作书库'}。`
                        : next.status === 'opted_out'
                            ? '当前已停用外置书库连接。'
                            : next.status === 'unbound'
                                ? '暂未检测到已绑定的原作书库。'
                                : '本环境尚未检测到外置书库扩展。');
                director?.changed?.();
            } else if (action === 'end') {
                if (!s?.lorecodexEpisode) return;
                await director?.perform?.('end-major');
                setNotice('当前事件已收束，等待下一次投掷。');
                director?.changed?.();
            } else if (action === 'resync-cursor') {
                if (!s) return;
                const ok = await director?.lorecodex?.resyncCursorFromRecent?.(ctx, s);
                if (ok) {
                    const label = formatAnchor(readView(ctx, s), s);
                    setNotice(label ? `已移至「${label}」，下次更新候选池时生效。` : '已按近期正文重新校准锚点。');
                } else {
                    setNotice('暂未获取到书库当前章节进度，可直接在上方手动选择。');
                }
                director?.changed?.();
            } else if (action === 'clear-divergence') {
                if (!s) return;
                director?.lorecodex?.clearDivergence?.(ctx, s);
                setNotice('已整理偏移记忆，本局后续将轻装前行。');
                director?.changed?.();
            }
        } catch {
            setNotice('暂时无法完成此操作，请稍后再试。');
        }
        safeRefresh();
    }

    const onClick = event => {
        const subBtn = event.target.closest('[data-lorecodex-submode]');
        if (subBtn && !subBtn.disabled) {
            const nextSubMode = subBtn.dataset.lorecodexSubmode;
            const ctx = context?.() || {};
            const s = director?.state?.(ctx) || director?.settingsState?.();
            if (!s) return;
            try {
                if (director?.lorecodex?.switchSubMode) {
                    director.lorecodex.switchSubMode(ctx, s, nextSubMode);
                } else {
                    director?.update?.({ lorecodexSubMode: nextSubMode });
                }
                const meta = SUBMODE_BY_KEY[nextSubMode];
                setNotice(meta ? `已切换为「${meta.full}」，下次更新候选池时生效。` : '');
                director?.changed?.();
            } catch {
                setNotice('暂时无法切换演绎方式，请稍后再试。');
            }
            safeRefresh();
            return;
        }
        const actionEl = event.target.closest('[data-lorecodex-action]');
        if (actionEl && !actionEl.disabled) {
            void runAction(actionEl.dataset.lorecodexAction);
        }
    };

    const onChange = event => {
        const target = event.target;
        const fieldName = target?.dataset?.lorecodexField;
        if (!fieldName) return;
        const ctx = context?.() || {};
        const s = director?.state?.(ctx) || director?.settingsState?.();
        if (!s) return;
        try {
            if (fieldName === 'baselineMode') {
                localBaselineMode = target.value;
                baselineCustomWrap.hidden = localBaselineMode !== 'custom';
                if (localBaselineMode === 'start') {
                    director?.update?.({ lorecodexBaselineOrder: 0 });
                    setNotice('已将沙盒起跑点设为原作开篇前夕。');
                } else if (localBaselineMode === 'current') {
                    const currentOrder = Number.isFinite(lastView?.cursorOrder) ? lastView.cursorOrder : (s.lorecodexState?.canonCursorOrder ?? null);
                    director?.update?.({ lorecodexBaselineOrder: currentOrder });
                    setNotice('已将沙盒起跑点同步至当前聊天进度。');
                } else {
                    const order = Number(baselineOrderSelect.value);
                    if (Number.isFinite(order)) director?.update?.({ lorecodexBaselineOrder: order });
                }
                director?.changed?.();
            } else if (fieldName === 'baselineOrder') {
                const raw = target.value;
                if (raw !== '') {
                    const order = Number(raw);
                    if (Number.isFinite(order)) {
                        director?.update?.({ lorecodexBaselineOrder: order });
                        setNotice(`沙盒起跑点已停在第 ${order} 章。`);
                        director?.changed?.();
                    }
                }
            } else if (fieldName === 'canonCursor') {
                const raw = target.value;
                const order = raw === '' ? null : Number(raw);
                if (raw === '' || Number.isFinite(order)) {
                    if (director?.lorecodex?.setCursor) {
                        director.lorecodex.setCursor(ctx, s, order, 'manual');
                    } else {
                        director?.update?.({ canonCursorOrder: order });
                    }
                    const chosen = target.selectedOptions?.[0]?.textContent || (order !== null ? `第 ${order} 章` : '自动定位');
                    setNotice(`已移至「${chosen}」，下次更新候选池时生效。`);
                    director?.changed?.();
                }
            } else if (fieldName === 'interludePace') {
                director?.update?.({ lorecodexInterludePace: target.value });
                setNotice('已调整卷间留白节奏，下次准备候选时生效。');
                director?.changed?.();
            }
        } catch {
            setNotice('暂时无法保存此项调整，请稍后再试。');
        }
        safeRefresh();
    };

    const onLibraryEvent = () => {
        if (disposed) return;
        const ctx = context?.() || {};
        const s = director?.viewState?.();
        if (s?.lorecodexMode) {
            void Promise.resolve(director?.lorecodex?.syncBinding?.(ctx, s, { manual: false })).finally(safeRefresh);
        } else {
            safeRefresh();
        }
    };

    host.addEventListener('click', onClick);
    host.addEventListener('change', onChange);
    win?.addEventListener?.('lorecodex:ready', onLibraryEvent);
    win?.addEventListener?.('lorecodex:binding-changed', onLibraryEvent);

    function dispose() {
        if (disposed) return;
        disposed = true;
        host.removeEventListener('click', onClick);
        host.removeEventListener('change', onChange);
        win?.removeEventListener?.('lorecodex:ready', onLibraryEvent);
        win?.removeEventListener?.('lorecodex:binding-changed', onLibraryEvent);
    }

    return { refresh, dispose };
}
