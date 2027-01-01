import { Director, uuid, KEY, DEFAULT_SETTINGS_KEY, hasV3Data, chatIdentity, findAutoRewriteAPI, isRewriteFallbackGeneration } from './engine.js';
import { PresetLibrary } from './presets.js';
import { HeaderLibrary } from './headers.js';
import { ConnectionSettings } from './connections.js';
import { isSecondaryPayload, markMainBody, matchesMainType } from './request-isolation.js';
import { requestPool } from './api.js';
import { mountUI } from './ui.js';
import { Discussion } from './discussion.js';
import { Diagnostics, inspectPrompt, errorCategory } from './diagnostics.js';
import { requestGenerationType, eventGenerationType, stripOwnedInjection } from './request-isolation.js';
import { placeEventInMessages } from './outgoing-injection.js';
import { forcePayload, installRequestTrace } from './request-trace.js';
import { installTavernHelperTrace } from './tavern-helper-trace.js';
import { PromptPreview } from './main-prompt.js';
import { EventArchive } from './event-archive.js';

const PROMPT_KEY = 'random_event_director_one_turn';
const INSTANCE_KEY = '__randomEventDirectorV1';

// A single release boundary, independent of later patch/version checks.
const RESET_301 = 'random_event_director_reset_301';
function initializeSettings(ctx) {
    const settings = ctx.extensionSettings;
    if (!settings || settings[RESET_301] === true) return;
    const defaults = settings[DEFAULT_SETTINGS_KEY];
    const chat = ctx.chatMetadata?.[KEY];
    // Pinned copies, adaptation records and resumable tours first shipped in 3.0.
    const alreadyV3 = hasV3Data(defaults) || hasV3Data(chat) || settings.random_event_director_preset_copies_v1
        || settings.random_event_director_preset_adaptations_v1 || settings.random_event_director_tour_step;
    // Without version evidence, defer shared preferences until a chat is opened.
    if (!alreadyV3 && !defaults && !chat && !settings.random_event_director_headers_v1) return;
    if (!hasV3Data(defaults)) delete settings[DEFAULT_SETTINGS_KEY];
    if (!alreadyV3) {
        delete settings.random_event_director_headers_v1;
        delete settings.random_event_director_discussion_preferences_v1;
        delete settings.random_event_director_workspace_ui_v1;
        delete settings.random_event_director_updates_v1;
        delete settings.random_event_director_tour_v1;
    }
    settings[RESET_301] = true;
    ctx.saveSettingsDebounced?.();
}

export function install(host = globalThis.Luker ?? globalThis.SillyTavern, doc = globalThis.document) {
    if (!host?.getContext) throw new Error('随机事件导演需要标准 SillyTavern.getContext()');
    globalThis[INSTANCE_KEY]?.dispose();
    const context = () => host.getContext();
    const ctx = context(), bus = ctx.eventSource, events = ctx.eventTypes;
    if (!bus?.on || !events?.GENERATION_STARTED || !ctx.setExtensionPrompt) throw new Error('酒馆缺少生成事件或隐藏提示词接口');
    let ui, requestTrace, injectionActive = false, refreshing = false, disposed = false;
    const diagnostics = new Diagnostics(context);
    const presets = new PresetLibrary({ storage: () => context().extensionSettings,
        persist: () => context().saveSettingsDebounced(), makeId: uuid });
    const headers = new HeaderLibrary({ storage: () => context().extensionSettings,
        persist: () => context().saveSettingsDebounced(), makeId: uuid });
    const connection = new ConnectionSettings({ storage: () => context().extensionSettings,
        persist: () => context().saveSettingsDebounced() });
    const director = new Director({ context, request: (ctx, messages, settings, signal, onProgress, kind) => {
        const config = connection.read();
        director.trace('副 AI 连接', 'info', config.isolatedEnvironment ? '通过初月独立环境发送副 AI 请求。'
            : '使用当前副 AI 连接发送请求；请求内容和凭据不写入日志。', { connectionMode: config.mode }, undefined, '');
        return requestPool(ctx, messages, settings, signal, config, onProgress, kind);
    }, presets, headers, connection, diagnostics,
        inject: text => {
            const current = context(), wasActive = injectionActive;
            if (!text && !wasActive && !current.extensionPrompts?.[PROMPT_KEY]?.value) return;
            try { current.setExtensionPrompt(PROMPT_KEY, text, 1, 0, false, 0); }
            catch (e) { director.trace(text ? '写入扩展提示词' : '清除扩展提示词', 'error', '酒馆的 setExtensionPrompt 接口抛出异常。'); throw e; }
            injectionActive = Boolean(text);
            if (text || wasActive) {
                try {
                    const store = current.extensionPrompts, readable = !!store && typeof store === 'object';
                    const matches = readable && store[PROMPT_KEY]?.value === text;
                    director.trace(text ? '写入扩展提示词' : '清除扩展提示词', readable && !matches ? 'warn' : (readable ? 'success' : 'info'),
                        text ? (readable ? (matches ? '酒馆扩展提示词中读回了本轮注入；还需检测最终请求。' : '调用接口后读回的内容不一致，可能被覆盖或宿主接口行为不同。') : '已调用酒馆注入接口，但此版本无法读取扩展提示词存储。')
                            : '本轮临时提示词已执行清除。', { characters: text.length, storeReadable: readable, storeMatches: matches });
                } catch { director.trace('注入存储检测', 'warn', '诊断无法读回扩展提示词；注入接口调用已完成，不改动生成流程。'); }
            }
        },
        persist: snapshot => snapshot.saveMetadata(), changed: () => { if (ui) refreshUI(); },
        log: (...args) => console.warn(...args) });
    const snapshot = current => ({ owner: chatIdentity(current), metadata: current.chatMetadata });
    // A late installation may find an already loaded chat. During autoload the
    // host can expose the file name with empty metadata before any rows arrive.
    director.loadedChat = ctx.chatMetadata?.integrity || ctx.chat?.length
        ? snapshot(ctx) : { owner: null, metadata: null };
    director.archive = new EventArchive(director, KEY);
    if (!director.chatLoading(ctx)) initializeSettings(ctx);
    const active = () => director.run || director.busy ? !director.chatLoading() : director.viewState()?.enabled;
    new Discussion(director);
    const promptPreview = new PromptPreview(director, context);
    director.readMainPrompt = (...args) => promptPreview.read(...args);
    diagnostics.startDeep = () => installTavernHelperTrace({ context, doc, record: (...args) => director.trace(...args) });
    requestTrace = installRequestTrace({ context, getHelper: () => diagnostics.helper, getEvent: () => {
        const state = director.viewState();
        if (!state?.enabled) return null;
        return director.forcedEvent(state);
    },
        bindMain: run => { if (run === director.run && !run.cycleKey) director.intercept(run.type); },
        onChatRename: (request, result) => director.archive.renamed(context(), request, result),
        onTransport: (...args) => director.transport(...args), record: (...args) => director.trace(...args) });
    const bindings = [], outgoingBindings = [];
    function listen(name, fn, late = false) {
        if (!events[name]) return;
        const guarded = (...args) => {
            if (name === 'GENERATION_STARTED' && args[2] === true) {
                promptPreview.start(args[1], true);
                if (!diagnostics.helper) director.trace('提示词预览通知','info','酒馆正在预览提示词，不计为主回合。');
                return;
            }
            if (name === 'GENERATE_AFTER_DATA' && args[1] === true) {
                promptPreview.assembled(args[0], true);
                return;
            }
            try { const result = fn(...args); if (result?.catch) result.catch(e => director.fail(e)); }
            catch (e) { director.trace('宿主事件异常', 'error', errorCategory(e)); director.clear(); director.fail(e); }
        };
        bus.on(events[name], guarded); bindings.push([events[name], guarded]);
        if (late) outgoingBindings.push([events[name], guarded]);
    }
    function rearmOutgoing(finalOnly = false) {
        if (typeof bus.makeLast !== 'function') return;
        for (const [name, handler] of outgoingBindings) {
            if (finalOnly && name === events.GENERATE_AFTER_DATA) continue;
            try { bus.makeLast(name, handler); }
            catch { director.trace('发送前监听顺序', 'warn', '宿主无法调整初月发送前处理的顺序，当前按原监听顺序执行。'); }
        }
    }
    const interceptor = (_chat, _size, _abort, type) => {
        if (!director.run || director.chatLoading()) return;
        try { director.intercept(type); } catch (e) { director.trace('注入异常', 'error', errorCategory(e)); director.clear(); director.fail(e); }
    };
    globalThis.randomEventDirectorInterceptor = interceptor;
    function refreshUI() {
        if (refreshing || disposed) return;
        refreshing = true;
        try {
            if (ui) ui.refresh();
            else ui = mountUI(director, context, doc);
        } catch (error) {
            director.trace('初月窗口','warn','界面暂不可用，保留当前生成和事件进度。' + errorCategory(error));
        } finally { refreshing = false; }
    }
    let lastLoad;
    function onChat() {
        const current = context(), next = snapshot(current);
        const stored = current.chatMetadata?.[KEY], length = current.chat?.length;
        if (lastLoad && lastLoad.owner === next.owner && lastLoad.metadata === next.metadata
            && (lastLoad.opened || lastLoad.stored === stored) && lastLoad.length === length) {
            lastLoad = { ...next, stored, length };
            if (!ui) refreshUI();
            return;
        }
        director.loadedChat = next;
        lastLoad = { ...next, stored, length };
        if (!director.chatLoading(current)) initializeSettings(current);
        director.switchChat();
        if (!ui) refreshUI();
    }
    // Luker installs the new chat before awaiting CHAT_CHANGED listeners. A slow
    // listener or a later metadata replacement can leave both launchers locked.
    director.syncChatForOpen = () => {
        const current = context(), { owner, metadata } = snapshot(current);
        const previous = director.loadedChat;
        if (!owner || !current.chat.length || typeof metadata.integrity !== 'string' || !metadata.integrity.trim()
            || metadata === previous.metadata || director.archive.current(current)?.loading
            || (owner !== previous.owner && metadata.integrity === previous.metadata?.integrity)) return false;
        onChat();
        // Opening can initialize the director state before the delayed notification.
        lastLoad.opened = true;
        return !director.chatLoading();
    };
    const ensureRewriteSubscription = () => director.ensureRewriteSubscription();
    ensureRewriteSubscription();
    // APP_READY can precede the response to /api/chats/get.
    listen('APP_READY', () => {
        ensureRewriteSubscription();
        const current = context();
        if (!director.chatLoading(current)) initializeSettings(current);
        if (!ui) refreshUI();
        rearmOutgoing();
    });
    listen('CHAT_CHANGED', onChat);
    listen('CHAT_LOADED', onChat);
    // Slash commands end before the host shows its stop button, so they do not
    // necessarily emit GENERATION_ENDED. Previews still start at the first hook.
    function startGeneration(type, options, dryRun) {
        const rewriteApi = ensureRewriteSubscription() || findAutoRewriteAPI();
        if (dryRun || !active() || context().onlineStatus === 'no_connection') return;
        if (isRewriteFallbackGeneration(context(), type, options, rewriteApi)) {
            director.trace('重写回退隔离', 'skip', '检测到非同楼回退重写请求，保持原事件上下文，不作为新一轮发言处理。', { generationType: type });
            return;
        }
        director.start(type, options); rearmOutgoing(); refreshUI();
    }
    listen('GENERATION_STARTED', (...args) => {
        if (!events.GENERATION_AFTER_COMMANDS) startGeneration(...args);
    });
    listen('GENERATION_AFTER_COMMANDS', startGeneration);
    listen('GENERATION_STOPPED', (...args) => { if (!active()) return; director.stop(false, eventGenerationType(args)); refreshUI(); });
    listen('GENERATION_ENDED', (...args) => { ensureRewriteSubscription(); if (!active()) return; director.end(eventGenerationType(args)); refreshUI(); });
    listen('MESSAGE_RECEIVED', (...args) => { ensureRewriteSubscription(); return active() && director.receive(...args); });
    listen('MESSAGE_EDITED', id => active() && director.invalidate('edit', id));
    listen('MESSAGE_DELETED', (length, details) => active() && director.invalidate('delete', length, details));
    listen('MESSAGE_SWIPED', id => active() && director.invalidate('swipe', id));
    listen('MESSAGE_SWIPE_DELETED', data => active() && director.invalidate('swipe-delete', data));
    const userStop = event => { if (event.target?.closest?.('#mes_stop') && active()) {
        director.stop(true);
        refreshUI();
    } };
    doc.addEventListener?.('click', userStop, true);
    // Both hosts filter the assembled array but retain its message objects.
    // Capture ownership before other send hooks can replace the messages.
    const mainRequests = new WeakMap();
    function ownsMessages(run, payload) {
        return mainRequests.get(payload) === run || (Array.isArray(payload?.messages)
            && payload.messages.some(row => mainRequests.get(row) === run));
    }
    if (events.CHAT_COMPLETION_SETTINGS_READY && bus.makeFirst) {
        const remember = payload => {
            const run = director.run;
            if (run && !run.completed && !run.stopped && ownsMessages(run, payload)) mainRequests.set(payload, run);
        };
        bus.makeFirst(events.CHAT_COMPLETION_SETTINGS_READY, remember);
        bindings.push([events.CHAT_COMPLETION_SETTINGS_READY, remember]);
    }
    function observeRequest(payload, dryRun, stage, final = false) {
        if (isSecondaryPayload(payload)) return;
        if (dryRun || payload?.dryRun === true) return;
        const currentCtx = context();
        const state = director.viewState(), run = director.run;
        const live = state?.enabled && run && run.owner === state.owner && run.metadata === currentCtx.chatMetadata;
        const rewriteApi = ensureRewriteSubscription() || findAutoRewriteAPI();
        const deferred = director.activeDeferredRewrite(currentCtx, state);
        const runActive = Boolean(live && !run.completed && !run.stopped);
        if (state?.enabled && !runActive && deferred
            && (rewriteApi?.getActiveJob?.()?.inplace === false || Boolean(currentCtx.chat?.at?.(-1)?.extra?.auto_rewrite_temporary))
            && (!requestGenerationType(payload) || requestGenerationType(payload) === 'normal')
            && Array.isArray(payload?.messages)) {
            const fallbackInjection = state.cycles?.[deferred.cycleKey]?.injection || '';
            if (final && fallbackInjection) {
                if (state.forceInjection) forcePayload(payload, fallbackInjection);
                else if (state.outgoingInjection) {
                    const result = placeEventInMessages(payload.messages, fallbackInjection, {
                        allowUser: true, mode: state.injectionMode });
                    if (result.changed) payload.messages = result.messages;
                }
                director.trace('重写回退注入保持', 'info', '已在非同楼回退重写请求中保持同一事件上下文。', {
                    characters: fallbackInjection.length,
                });
            }
            return;
        }
        const main = live && matchesMainType(run,payload);
        if (state?.forceInjection && main && !final && Array.isArray(payload?.prompt)) {
            for (const row of payload.prompt) if (row && typeof row === 'object') mainRequests.set(row,run);
        }
        // Template hints are independent of whether an event is being injected.
        // In particular, force mode can exit early without a pending event.
        if (state?.enabled && state.storyMode && state.doupoChoice !== 'on' && state.storyIndex?.materials &&
            run && director.busy && !run.completed && !run.stopped && !run.overlapped && !run.ownershipUncertain &&
            run.owner === state.owner && run.metadata === context().chatMetadata) {
            const kind = requestGenerationType(payload);
            if (final && (!kind || kind === run.type) && (ownsMessages(run,payload) ||
                (typeof payload.prompt === 'string' && kind === run.type))) {
                try { director.story.observeBranches(run, state.storyIndex, payload); }
                catch { /* Optional template hints must not interrupt outgoing injection. */ }
            }
        }
        if (state?.enabled && state.forceInjection) {
            if (!live) return;
            const existing = state.cycles?.[run.cycleKey]?.injection;
            if (!main) {
                if (final && existing) stripOwnedInjection(payload,existing);
                return;
            }
            // Only the assembly chain can claim an unmarked chat-completion
            // request. Independent plugins also use the host's final hook.
            if (final && Array.isArray(payload?.messages) && !ownsMessages(run,payload) &&
                !(existing && inspectPrompt(payload,existing).found)) return;
            if (!run.cycleKey) {
                try { director.intercept(run.type); } catch { /* Keep the selected event available to the transport fallback. */ }
            }
            const current = director.forcedEvent(state);
            if (!current?.injection) return;
            const changed = final && forcePayload(payload, current.injection);
            const check = inspectPrompt(payload, current.injection, current.event.content);
            if (final && run && !run.stopped && !run.completed && run.metadata === current.metadata && check.found) {
                run.injected = true; if (director.diagnosticRun) director.diagnosticRun.injected = true;
                director.requestChecked(check, true);
                markMainBody(run,payload,current.injection);
            }
            director.trace(final ? '强制注入对象' : stage, check.found ? 'success' : 'warn',
                check.found ? '已在当前聊天的生成请求中检测到本轮事件。'
                    : '此阶段没有检测到事件，继续等待传输层检查；没有新抽取事件。',
                { generationType: requestGenerationType(payload) || 'unknown', injectionTarget: Array.isArray(payload?.messages) ? 'system' : 'prompt-prefix',
                    forceInjection: true, changed: Boolean(changed), characters: current.injection.length });
            return;
        }
        if (!state || !run || run.metadata !== context().chatMetadata || state.owner !== run.owner) return;
        const type = requestGenerationType(payload);
        let cycle = state.cycles[run.cycleKey];
        if (type && (!['normal', 'regenerate', 'swipe', 'continue', 'append'].includes(type) || type !== run.type)) {
            if (!run.stopped && !run.completed) director.background(type);
            if (final && cycle?.injection && stripOwnedInjection(payload, cycle.injection)) director.trace('后台请求隔离', 'success', '从明确属于后台的发送数据中移除了初月本轮注入；其他扩展内容与主回合存储保持原样。');
            return;
        }
        if (run.stopped || run.completed) return;
        if (run.ownershipUncertain) {
            if (final && cycle?.injection) stripOwnedInjection(payload, cycle.injection);
            director.trace('请求归属检查', 'warn', '多个正文请求重叠，无法安全确定事件归属；不强制注入，不消费待用事件。'); return;
        }
        if (!type && run.overlapped) {
            director.trace('请求归属检查', 'skip', '此请求没有足够的主回合归属信息，或生成类型不同；不将后台请求当作主回复检测。'); return;
        }
        if (!director.busy || !director.diagnosticRun?.eligible) return;
        if (!final && Array.isArray(payload?.prompt)) {
            run.assembledMessages = true;
            for (const row of payload.prompt) if (row && typeof row === 'object') mainRequests.set(row, run);
        }
        // Independent generators also call the final hook with type "normal".
        // Never add an event to an unrelated request or use it to confirm delivery.
        if (final && Array.isArray(payload?.messages) && !ownsMessages(run, payload)) {
            const check = cycle?.injection && inspectPrompt(payload, cycle.injection, cycle.event?.content);
            if (!check?.found) {
                // With no identifiable main request, keep the event pending. A
                // later verified send can still confirm it, but never patch this one.
                if (!run.assembledMessages && !run.requestFinal && check)
                    director.requestChecked(state.outgoingInjection ? { readable: false } : check, true);
                return;
            }
        }
        if (final) director.requestChecked({ readable: false }, true);
        // The final event carries a type, unlike prompt-ready. Never force a repair into
        // an untyped request that might be a helper's independent recall or summary.
        if (final && type === run.type && state.outgoingInjection && Array.isArray(payload.messages)) {
            if (!run.cycleKey) {
                try { director.intercept(run.type); }
                catch { director.trace('出站事件整理', 'warn', '原生注入接口异常，继续检查已经绑定的事件是否可以直接补写。'); }
                cycle = state.cycles[run.cycleKey];
            }
            if (director.run === run && !run.stopped && !run.completed && !run.ownershipUncertain && cycle?.event && cycle.injection
                && !(cycle.status === 'consumed' && run.type === 'normal')) {
                const result = placeEventInMessages(payload.messages, cycle.injection, {
                    allowUser: ['normal', 'regenerate', 'swipe'].includes(run.type), mode: state.injectionMode });
                if (result.changed) payload.messages = result.messages;
                const verified = inspectPrompt(payload, cycle.injection, cycle.event.content);
                if (verified.found) {
                    run.injected = true; director.diagnosticRun.injected = true;
                    director.trace('出站事件整理', result.changed ? 'success' : 'info', result.changed
                        ? (state.injectionMode === 'system' ? '已将本轮事件整理为一份独立系统消息并自检；不附着在聊天楼层中。'
                            : result.reason === 'moved' ? '已将初月事件整理到玩家消息前部并自检；其他扩展内容保持原样。'
                            : result.count > 1 ? '已合并初月事件的重复副本并自检；其他扩展内容保持原样。'
                                : '发送前发现事件缺失，已从当前回合补回并自检；未重新抽取事件。')
                        : '完整事件已在请求中；当前格式不适合移动，保留原位置，避免破坏预填或其他内容。',
                        { count: result.count || 0, characters: cycle.injection.length, injectionMode: state.injectionMode });
                } else director.trace('出站事件整理', 'warn', '无法确认完整事件已进入当前发送数据；保留事件，不将本次标记为已使用。');
            }
        }
        if (!run.injected || !cycle?.event) {
            director.trace(stage, director.diagnosticRun?.intercepted ? 'skip' : 'warn', director.diagnosticRun?.intercepted
                ? '本轮没有事件注入，组装的请求无需包含事件。' : '已经组装主请求，但没有收到本插件的注入回调。'); return;
        }
        const check = inspectPrompt(payload, cycle.injection, cycle.event.content);
        director.requestChecked(check, final);
        if (director.diagnosticRun) director.diagnosticRun.observed = check.readable || director.diagnosticRun.observed;
        director.trace(stage, !check.readable ? 'warn' : (check.found ? 'success' : (check.eventFound || check.truncated ? 'warn' : 'error')),
            !check.readable ? '此请求数据没有可读取的文本提示词，无法核对注入。'
                : check.found ? '检测到完整事件注入。此检测不代表模型已收到或一定遵循该事件。'
                    : check.truncated ? '请求过长，诊断只检测了部分文本；未检测到完整注入，无法判定丢失。'
                    : check.eventFound ? '检测到事件内容，但完整注入模板不一致；提示词可能被改写。'
                        : '已调用注入接口，但此阶段的主请求中没有检测到事件；请检查提示词组装、截断或其他扩展覆盖。',
            { expectedCharacters: cycle.injection?.length || 0, scannedCharacters: check.scannedCharacters, eventFound: check.eventFound, truncated: check.truncated });
    }
    function observeSafely(payload, dryRun, stage, final = false) {
        try { observeRequest(payload, dryRun, stage, final); }
        catch { director.trace(stage, 'warn', '此阶段的注入检查或整理出现异常；普通聊天继续，无法确认时保留待用事件。'); }
    }
    listen('GENERATE_AFTER_DATA', (data, dryRun) => { rearmOutgoing(true); observeSafely(data, dryRun, '主请求组装检测'); }, true);
    listen('CHAT_COMPLETION_SETTINGS_READY', data => {
        observeSafely(data, false, 'Chat Completion 发送前检测', true);
    }, true);
    listen('TEXT_COMPLETION_SETTINGS_READY', data => {
        observeSafely(data, false, 'Text Completion 发送前检测', true);
    }, true);
    diagnostics.record('插件加载', 'success', '导演系统已启动。日常日志记录初月自身运行状态，深度诊断可临时追踪其他插件的调用。',
        { assembledHook: !!events.GENERATE_AFTER_DATA, requestHook: !!events.CHAT_COMPLETION_SETTINGS_READY }, { owner: null });
    if (!events.GENERATE_AFTER_DATA) diagnostics.record('宿主兼容性', 'warn', '酒馆没有提供主请求组装事件；部分注入检测不可用，不能据此判定注入失败。', {}, { owner: null });
    if (!bus.makeLast) diagnostics.record('宿主兼容性', 'warn', '宿主没有监听顺序调整接口；发送前整理仍可运行，但无法确保排在后加载的扩展之后。', {}, { owner: null });
    rearmOutgoing();
    if (ctx.extensionPrompts?.[PROMPT_KEY]?.value) director.clear();
    if (!director.chatLoading(ctx)) director.archive.enter(ctx);
    if (!doc.body && doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', refreshUI, { once:true });
    else refreshUI();
    function onPageHide(event) {
        // A cached page resumes with its existing plugin instance and event bindings.
        if (!event.persisted) dispose();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        promptPreview.cancel();
        requestTrace.dispose();
        for (const [name, handler] of bindings) bus.removeListener?.(name, handler);
        diagnostics.setDeep(false);
        doc.removeEventListener?.('DOMContentLoaded',refreshUI);
        doc.removeEventListener?.('click', userStop, true);
        director.dispose();
        try { ui?.dispose(); } catch { /* A removed host panel must not leave the instance registered. */ }
        if (globalThis.randomEventDirectorInterceptor === interceptor) delete globalThis.randomEventDirectorInterceptor;
        globalThis.removeEventListener?.('pagehide', onPageHide);
        if (globalThis[INSTANCE_KEY]?.director === director) delete globalThis[INSTANCE_KEY];
    }
    globalThis.addEventListener?.('pagehide', onPageHide);
    const instance = { director, diagnostics, dispose }; globalThis[INSTANCE_KEY] = instance;
    return instance;
}

if ((globalThis.Luker ?? globalThis.SillyTavern)?.getContext && globalThis.document) {
    try { install(); } catch (e) { console.error('[随机事件导演] 加载失败；普通聊天不受影响', e); }
}
