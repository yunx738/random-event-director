// Observe helper metadata and API calls only. Never export script code, variables or call arguments.
import { callerEvidence } from './request-trace.js';
import { requestGenerationType } from './request-isolation.js';
const METHODS = ['generate', 'generateRaw', 'stopGenerationById', 'stopAllGeneration',
    'triggerSlash', 'triggerSlashWithResult', 'eventEmit', 'eventEmitAndWait'];
const SCOPES = ['global', 'preset', 'character'];
const clean = (value, max = 120) => typeof value === 'string'
    ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, max) : '';
const identity = frame => {
    const value = frame?.id || frame?.name || '';
    const match = /^TH-script--(.+)--([^\s]+)$/.exec(value);
    return match ? { scriptName: clean(match[1]), scriptId: clean(match[2]), scriptScope: 'unknown' } : null;
};

export function installTavernHelperTrace({ host = globalThis, doc = host.document, context, record, now = Date.now }) {
    let disposed = false, callNumber = 0, current = null, inventoryKey = '', helperSeen = false;
    let lastMetadata, lastHelper, lastTreeAPI, lastQueryAt = 0, scheduled = false;
    const hooks = [], metadata = new Map(), frames = new Map(), calls = new Map(), generations = new Map();
    const log = (stage, status, message, details = {}) => {
        if (!disposed) { try { record(stage, status, message, details); } catch { /* Passive diagnostics. */ } }
    };
    const describe = call => call ? { helperCallId: call.id, helperMethod: call.method,
        scriptName: call.scriptName, scriptId: call.scriptId, scriptScope: call.scriptScope, ...call.caller } : {};
    const chatMetadata = () => { try { return context?.()?.chatMetadata; } catch { return null; } };
    let eventTypes = {}; try { eventTypes = context?.()?.eventTypes || {}; } catch { /* Optional context. */ }
    const refreshEvents = new Set(['APP_READY', 'CHAT_CHANGED', 'CHAT_LOADED', 'OAI_PRESET_CHANGED_AFTER',
        'PRESET_CHANGED', 'SETTINGS_UPDATED'].map(key => eventTypes[key]).filter(Boolean));
    function scheduleQuery() {
        if (disposed || scheduled) return;
        scheduled = true;
        const refresh = () => { scheduled = false; if (!disposed) query(false); };
        if (host.setTimeout) host.setTimeout(refresh, 0);
        else Promise.resolve().then(refresh);
    }
    function sourceFromStack(stack) {
        const found = [];
        for (const [frame, item] of frames) {
            // A blob URL belongs to a specific iframe; no URL is copied into the report.
            try { if (frame.src?.startsWith('blob:') && String(stack).includes(frame.src)) found.push(item); } catch { /* Removed iframe. */ }
        }
        return found.length === 1 ? found[0] : null;
    }
    function wrap(target, method, source) {
        if (!target) return;
        let original; try { original = target[method]; } catch { return; }
        if (typeof original !== 'function' || hooks.some(h => h.target === target && h.method === method && h.wrapper === original)) return;
        function wrapper(...args) {
            if (disposed || current) return original.apply(this, args);
            if (['eventEmit', 'eventEmitAndWait'].includes(method)
                && !Object.values(eventTypes).filter(x => /generat|message/i.test(x)).includes(args[0])
                && !['js_generation_requested', 'js_generation_started', 'js_generation_ended'].includes(args[0])) return original.apply(this, args);
            const identified = source ? { ...source, ...(metadata.get(source.scriptId) || {}) } : sourceFromStack(new Error().stack);
            const call = { id: `助手调用 ${++callNumber}`, method, ...(identified || {
                scriptName: '未知', scriptId: '', scriptScope: 'unknown' }), caller: callerEvidence(new Error().stack), metadata: chatMetadata() };
            calls.set(call.id, call);
            log('酒馆助手脚本调用', 'info', identified ? '直接捕获到此脚本调用助手接口；接口调用不等于已经发送 HTTP 请求。'
                : '捕获到助手接口调用，但没有可确认的脚本身份。',
                { ...describe(call), scriptEvidence: identified ? 'api-call' : 'unknown' });
            const before = current; current = call;
            let result;
            try { result = original.apply(this, args); }
            catch (error) { calls.delete(call.id); log('酒馆助手调用结束', 'warn', '助手接口抛出异常；保留原异常，不记录错误原文。', describe(call)); throw error; }
            finally { current = before; }
            const finish = failed => {
                calls.delete(call.id);
                log('酒馆助手调用结束', failed ? 'warn' : 'info', failed ? '助手调用未正常完成；不记录结果或原始错误。' : '助手调用已结束；不记录返回内容。', describe(call));
            };
            // Return the original result/promise unchanged; don't serialize arguments or results.
            if (result && typeof result.then === 'function') result.then(() => finish(false), () => finish(true));
            else finish(false);
            return result;
        }
        try { target[method] = wrapper; if (target[method] === wrapper) hooks.push({ target, method, original, wrapper }); } catch { /* Read-only API. */ }
    }
    function scan() {
        if (disposed) return;
        const helper = host.TavernHelper;
        if (helper && !helperSeen) {
            helperSeen = true;
            let version = ''; try { version = clean(helper.getTavernHelperVersion?.()); } catch { /* Optional API. */ }
            log('酒馆助手连接', 'info', '已连接酒馆助手诊断。脚本列表只表示配置或窗口状态；直接调用和请求关联分别记录。', { helperAvailable: true, helperVersion: version || '未知' });
        }
        for (const method of METHODS) wrap(helper, method, null);
        let present = [];
        try { present = [...(doc?.querySelectorAll?.('iframe[id^="TH-script--"]') || [])]; } catch { /* Optional DOM. */ }
        for (const frame of frames.keys()) if (!present.includes(frame)) frames.delete(frame);
        for (const frame of present) {
            const id = identity(frame); if (!id) continue;
            const known = metadata.get(id.scriptId), item = { ...id, ...(known || {}) };
            frames.set(frame, item);
            try {
                const win = frame.contentWindow;
                for (const method of METHODS) wrap(win, method, item);
                // Some scripts use their frame's TavernHelper.generate instead of the global generate.
                if (win?.TavernHelper && win.TavernHelper !== helper) for (const method of METHODS) wrap(win.TavernHelper, method, item);
            } catch { /* Cross-origin frame: metadata stays visible, API interception is unavailable. */ }
        }
    }
    function query(force = true) {
        if (disposed) return;
        try {
            const helper = host.TavernHelper, rows = [];
            lastQueryAt = now(); lastHelper = helper; lastTreeAPI = helper?.getScriptTrees;
            const hasTreeAPI = typeof lastTreeAPI === 'function';
            let scopesRead = 0;
            metadata.clear();
            if (hasTreeAPI) {
                for (const scope of SCOPES) {
                    let trees; try { trees = helper.getScriptTrees({ type: scope }); } catch { continue; }
                    if (!Array.isArray(trees)) continue;
                    scopesRead++;
                    const visit = (tree, parentEnabled = true) => {
                        if (!tree || rows.length >= 100) return;
                        const enabled = parentEnabled && tree.enabled === true;
                        if (tree.type === 'folder') { for (const child of (Array.isArray(tree.scripts) ? tree.scripts : [])) visit(child, enabled); }
                        else if (tree.type === 'script') {
                            const row = { scriptId: clean(tree.id), scriptName: clean(tree.name), scriptScope: scope, scriptEnabled: enabled };
                            rows.push(row); metadata.set(row.scriptId, row);
                        }
                    };
                    for (const tree of trees) visit(tree);
                }
            }
            scan();
            const activeIds = new Set([...frames.values()].map(x => x.scriptId));
            for (const row of rows) row.scriptWindowPresent = activeIds.has(row.scriptId);
            for (const item of frames.values()) if (!metadata.has(item.scriptId)) rows.push({ ...item, scriptWindowPresent: true });
            const key = JSON.stringify({ helperAvailable: Boolean(helper), hasTreeAPI, scopesRead, rows });
            const ownerMetadata = chatMetadata();
            if (force || key !== inventoryKey || ownerMetadata !== lastMetadata) {
                inventoryKey = key; lastMetadata = ownerMetadata;
                const scriptListAvailable = scopesRead === SCOPES.length;
                let message = '已查询全局、预设和当前角色卡脚本。启用或窗口存在不代表它发起了当前请求。';
                if (!helper) message = '当前未检测到酒馆助手。它是可选扩展，不影响生成。稍后加载时初月会自动接入。';
                else if (!hasTreeAPI) message = '当前酒馆助手未提供脚本列表接口，仅记录检测到的脚本窗口，不影响生成。';
                else if (!scopesRead) message = '酒馆助手脚本列表查询失败，仅记录检测到的脚本窗口，不影响生成。';
                else if (!scriptListAvailable) message = '酒馆助手部分脚本列表查询失败，记录可能不完整，不影响生成。';
                log('酒馆助手脚本查询', hasTreeAPI && !scriptListAvailable ? 'warn' : 'info', message,
                    { helperAvailable: Boolean(helper), scriptListAvailable, scriptCount: rows.length });
                for (const row of rows.slice(0, 100)) log('酒馆助手脚本状态', 'info', '只记录脚本名字、标识和状态，不记录或执行脚本内容。', row);
            }
        } catch { log('酒馆助手脚本查询', 'warn', '助手查询接口暂不可用；继续普通请求诊断，不影响生成。'); }
    }
    function evidence(stack = '') {
        if (current) return { ...describe(current), scriptEvidence: current.scriptId ? 'api-call' : 'unknown' };
        const fromFrame = sourceFromStack(stack);
        if (fromFrame) return { scriptName: fromFrame.scriptName, scriptId: fromFrame.scriptId, scriptScope: fromFrame.scriptScope, scriptEvidence: 'iframe-stack' };
        const sameChat = [...calls.values()].filter(c => c.metadata === chatMetadata() && ['generate', 'generateRaw', 'triggerSlash', 'triggerSlashWithResult'].includes(c.method));
        if (!sameChat.length) return { scriptEvidence: 'unknown' };
        return { scriptEvidence: 'candidate', helperActiveCalls: sameChat.length,
            candidateScripts: [...new Set(sameChat.map(c => `${c.scriptName}（${c.id}）`))].join('；').slice(0, 500) };
    }
    function onEvent(name, args) {
        if (refreshEvents.has(name)) scheduleQuery();
        if (name === eventTypes.GENERATION_STARTED) query(false);
        const names = ['js_generation_requested', 'js_generation_started', 'js_generation_ended'];
        if (!names.includes(name)) return evidence(new Error().stack);
        const generationId = name === 'js_generation_ended' ? args[1] : args[0];
        // Keep the host's opaque generation ID private; reports use our own call number.
        if (name === 'js_generation_requested' && typeof generationId === 'string' && current) {
            generations.set(generationId, current);
            if (generations.size > 100) generations.delete(generations.keys().next().value);
        }
        const call = generations.get(generationId), details = call
            ? { ...describe(call), scriptEvidence: call.scriptId ? 'generation-id' : 'unknown' } : evidence();
        log('酒馆助手生成通知', 'info', '助手生成生命周期通知；与实际 HTTP 请求分开计数，不记录正文或配置。', { helperEvent: name, ...details });
        if (name === 'js_generation_ended') generations.delete(generationId);
        return details;
    }
    const load = event => { if (identity(event.target)) scheduleQuery(); };
    doc?.addEventListener?.('load', load, true);
    let observer;
    if (host.MutationObserver && doc?.documentElement) {
        observer = new host.MutationObserver(records => {
            if (records.some(r => [...r.addedNodes, ...r.removedNodes].some(n => n?.matches?.('iframe[id^="TH-script--"]') || n?.querySelector?.('iframe[id^="TH-script--"]')))) scheduleQuery();
        });
        observer.observe(doc.documentElement, { childList: true, subtree: true });
    }
    // Cheap hook scan every two seconds; metadata polling is slower and logs only changes.
    const timer = host.setInterval?.(() => { try {
        if (host.TavernHelper !== lastHelper || host.TavernHelper?.getScriptTrees !== lastTreeAPI
            || chatMetadata() !== lastMetadata || now() - lastQueryAt >= 10000) query(false);
        else scan();
    } catch { /* Diagnostic only. */ } }, 2000);
    timer?.unref?.();
    query();
    // Use normal subscriptions instead of replacing the host's dispatcher.
    const bus = context?.()?.eventSource;
    const subscriptions = [];
    let notification = 0;
    const watched = new Map(['GENERATION_STARTED','GENERATION_ENDED','GENERATION_STOPPED','MESSAGE_RECEIVED',
        'MESSAGE_EDITED','MESSAGE_DELETED','MESSAGE_SWIPED','MESSAGE_SWIPE_DELETED']
        .filter(key => eventTypes[key]).map(key => [eventTypes[key],key]));
    const names = new Set([...watched.keys(), ...refreshEvents, 'js_generation_requested','js_generation_started','js_generation_ended']);
    if (bus?.on && bus.removeListener) for (const name of names) {
        const handler = (...args) => {
            if (disposed) return;
            try {
                const helper = onEvent(name,args);
                if (!watched.has(name)) return;
                const preview = name === eventTypes.GENERATION_STARTED && args[2] === true;
                const type = args.find(value => typeof value === 'string');
                log(preview ? '提示词预览通知' : '生成通知来源', 'info', preview ? '酒馆正在预览提示词，不计为主回合。'
                    : '记录酒馆通知，调用链仅为来源线索。', {notificationNumber:++notification,
                        notificationType:watched.get(name), generationType:requestGenerationType({type:type || null}) || 'unknown',
                        ...callerEvidence(new Error().stack), ...helper});
            } catch { /* Never interrupt host events for diagnostic metadata. */ }
        };
        try { bus.on(name,handler); subscriptions.push([name,handler]); } catch { /* Optional host events. */ }
    }
    return { query, evidence, onEvent, dispose() {
        for (const [name,fn] of subscriptions) try { bus.removeListener(name,fn); } catch { /* Host already closed. */ }
        disposed = true; observer?.disconnect(); host.clearInterval?.(timer); doc?.removeEventListener?.('load', load, true);
        for (const h of hooks.slice().reverse()) { try { if (h.target[h.method] === h.wrapper) h.target[h.method] = h.original; } catch { /* Removed frame. */ } }
        hooks.length = 0; calls.clear(); frames.clear(); metadata.clear(); generations.clear();
    } };
}
