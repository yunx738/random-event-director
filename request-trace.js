import { placeEventInMessages } from './outgoing-injection.js';
import { stripOwnedInjection, requestGenerationType, noteStatus, secondaryResponse, secondarySignal, hasActiveSecondary, ownsTransport, TOOL_KEYS, hasToolCall } from './request-isolation.js';
import { inspectPrompt, bodyFailureMessages } from './diagnostics.js';

const ownFolder = new URL('.', import.meta.url).pathname.split('/').filter(Boolean).at(-1);
const ownFolders = new Set([ownFolder, 'random-event-director', 'random-event-director-special']);
const MAX_BODY = 2000000;

// Only extension-relative locations leave this function. Never export a raw stack or URL.
export function callerEvidence(stack = '') {
    const plugins = [], frames = [];
    const normalized = String(stack).replaceAll('\\', '/');
    const pattern = /\/scripts\/extensions\/third-party\/([^\s/?#():]+)\/([^\s?#():]+\.m?js)(?::(\d+)(?::(\d+))?)?/g;
    for (const match of normalized.matchAll(pattern)) {
        let folder; try { folder = decodeURIComponent(match[1]); } catch { continue; }
        folder = folder.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100);
        if (!folder || ownFolders.has(folder)) continue;
        if (!plugins.includes(folder)) plugins.push(folder);
        const location = `${folder}/${match[2].slice(0, 160)}${match[3] ? ':' + match[3] : ''}${match[4] ? ':' + match[4] : ''}`;
        if (!frames.includes(location)) frames.push(location);
        if (frames.length >= 5) break;
    }
    return { sourceEvidence: plugins.length ? 'stack' : 'unknown', sourcePlugins: plugins.join(', ') || '未知', sourceFrames: frames.join('; ') };
}

export function forcePayload(payload, injection) {
    if (!payload || !injection || typeof payload !== 'object') return false;
    try {
        for (const key of ['messages', 'prompt']) {
            if (Array.isArray(payload[key])) {
                const result = placeEventInMessages(payload[key], injection, { mode: 'system' });
                if (result.changed) { payload[key] = result.messages; return true; }
                return false;
            }
        }
        if (typeof payload.prompt === 'string' && payload.prompt.length <= MAX_BODY) {
            const clean = { prompt: payload.prompt }; stripOwnedInjection(clean, injection);
            payload.prompt = `${injection}\n\n${clean.prompt}`; return true;
        }
    } catch { /* A diagnostic build must not break a request it cannot rewrite. */ }
    return false;
}

function endpointType(url, location) {
    let parsed;
    try { parsed = new URL(String(url), location?.href || 'http://localhost'); } catch { return null; }
    const {pathname} = parsed;
    if (/\/chat\/completions\/?$/.test(pathname)) return 'chat-api';
    const sameOrigin = parsed.origin === (location?.origin || 'http://localhost');
    if (sameOrigin && /\/api\/chats\/rename\/?$/.test(pathname)) return 'chat-rename';
    if (/\/api\/backends\/chat-completions\/generate\/?$/.test(pathname)) return sameOrigin ? 'chat-backend' : 'external';
    if (/\/api\/backends\/(?:text-completions|kobold|koboldhorde|novel)\/generate\/?$/.test(pathname)) return sameOrigin ? 'text-backend' : null;
    return null;
}
function safeModel(value) {
    const text = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120) : '未知';
    return /bearer|sk-|[?&=]|https?:/i.test(text) ? '已隐藏异常模型字段' : text;
}

// Observe the body's existing consumer. No clone, parallel reader, or unbounded SSE buffer.
export function observeResponse(response, finished, secondary) {
    let unknown = false, recognized = false, ended = false, content = false, toolCall = false;
    let failed = !response.ok, received = false, tail = '', structuredRead = 0;
    // Only a director stream can need a complete JSON response in place of SSE.
    let format = secondary?.onDocument ? 'detect' : 'events';
    const decoder = new TextDecoder();
    const finish = (ok, reason) => {
        if (ended || (ok && structuredRead)) return;
        if (ok && format === 'json') {
            try { whole(JSON.parse(tail + decoder.decode())); }
            catch { reason = 'invalid-json'; }
        } else if (ok && tail.trim()) {
            const line = tail.trim().replace(/^data:\s*/, '');
            if (line !== '[DONE]') {
                try { data(JSON.parse(line)); } catch { /* A partial frame is not a successful reply. */ }
            }
        }
        tail = '';
        ended = true;
        const complete = ok && content && !failed;
        finished(complete, complete ? undefined : reason || (failed ? 'api-error' : toolCall ? 'tool-calls'
            : unknown && !recognized ? 'unrecognized-body' : received ? 'no-model-content' : 'empty-body'));
    };
    const readFailed = error => finish(false, error?.name === 'AbortError' ? 'cancelled'
        : error?.name === 'SyntaxError' ? 'invalid-json' : 'read-error');
    const data = value => {
        received = true;
        // The host may return only extracted text. Never log tool arguments.
        if (!toolCall && hasToolCall(value)) {
            toolCall = true;
            if (secondary) secondary.toolCall = true;
        }
        if (value?.error || value?.type === 'error' || value?.type === 'response.failed') failed = true;
        if (value?.candidates?.some?.(c => c?.content?.parts?.some?.(p => !p.thought && p.text?.trim?.()))
            || value?.delta?.text?.trim?.() || (value?.type === 'response.output_text.delta' && value.delta?.trim?.())
            || value?.output?.some?.(o => o?.content?.some?.(p => p?.type === 'output_text' && p.text?.trim?.()))) content = true;
        const choices = Array.isArray(value?.choices) ? value.choices : [];
        if (typeof value === 'string' && value.trim()) content = true;
        const hasText = x => typeof x === 'string' ? x.length > 0
            : Array.isArray(x) && x.some(p => !p?.thinking && (typeof p === 'string' ? p : p?.text));
        if (choices.some(c => hasText(c?.message?.content) || hasText(c?.delta?.content) || c?.text)
            || hasText(value?.content) || value?.token || value?.text || value?.results?.some?.(r => r?.text)) content = true;
        if (value && typeof value === 'object' && !failed && !content) {
            if (['choices','content','text','results','candidates','output'].some(k => Object.hasOwn(value,k))
                || ['content_block_delta','response.completed','message_stop'].includes(value.type)) recognized = true;
            else if (Object.keys(value).length && !value.usage) unknown = true;
        }
    };
    const whole = value => {
        data(value);
        secondary?.onDocument?.(value);
    };
    const chunk = value => {
        if (ended) return;
        const text = typeof value === 'string' ? value : value instanceof Uint8Array ? decoder.decode(value, { stream: true }) : '';
        if (!text) { if (value?.data) { try { data(JSON.parse(value.data)); } catch { /* Unknown SSE format. */ } } return; }
        received = true;
        if (format === 'detect') {
            if (!text.trimStart()) return;
            format = /^\s*\{/.test(text) ? 'json' : 'events';
        }
        if (format === 'json') {
            if (tail.length + text.length > MAX_BODY) {
                tail = '';
                format = 'oversized';
                secondary.oversized = true;
            } else tail += text;
            return;
        }
        if (format === 'oversized') return;
        tail += text;
        let newline;
        while ((newline = tail.indexOf('\n')) >= 0) {
            const line = tail.slice(0, newline).trim(); tail = tail.slice(newline + 1);
            if (line.startsWith('data:') && line !== 'data: [DONE]') {
                try { data(JSON.parse(line.slice(5).trim())); } catch { /* Incomplete/unsupported data. */ }
            }
        }
        if (tail.length > 8192) tail = ''; // Keep SSE observation bounded to a partial line.
    };
    for (const method of ['json', 'text']) {
        const original = response[method];
        if (typeof original !== 'function') continue;
        try { response[method] = function (...args) {
            structuredRead++;
            let result;
            try { result = original.apply(this, args); } catch (error) { structuredRead--; readFailed(error); throw error; }
            result.then(value => {
                structuredRead--;
                if (method === 'json') whole(value);
                else { try { whole(JSON.parse(value)); } catch { chunk(value); } }
                finish(true);
            }, error => { structuredRead--; readFailed(error); });
            return result;
        }; } catch { /* Frozen response: leave normal consumption intact. */ }
    }
    const body = response.body;
    if (!body) { finish(false, 'empty-body'); return response; }
    function watchReader(stream, inspect = true) {
        const getReader = stream?.getReader;
        if (typeof getReader !== 'function') return;
        try { stream.getReader = function (...args) {
        const reader = getReader.apply(this, args), read = reader.read, cancel = reader.cancel;
        reader.read = function (...values) {
            const result = read.apply(this, values);
            result.then(row => { if (row.done) finish(true); else if (inspect) chunk(row.value); }, readFailed);
            return result;
        };
        if (cancel) reader.cancel = function (...values) { finish(false, 'cancelled'); return cancel.apply(this, values); };
        reader.closed?.catch(readFailed);
        return reader;
        }; } catch { /* Read-only stream. */ }
    }
    watchReader(body);
    const through = body.pipeThrough, to = body.pipeTo;
    const observer = () => new TransformStream({ transform(value, controller) { chunk(value); controller.enqueue(value); }, flush() { finish(true); } });
    if (typeof through === 'function' && typeof TransformStream === 'function') try {
        body.pipeThrough = function (transform, options) {
            watchReader(transform?.readable, false);
            const observed = through.call(this, observer(), options);
            return observed.pipeThrough(transform, options);
        };
        if (typeof to === 'function') body.pipeTo = function (destination, options) {
            const result = through.call(this, observer(), options).pipeTo(destination, options);
            result.catch(readFailed); return result;
        };
    } catch { /* Unsupported pipeline: retain event rather than assume success. */ }
    return response;
}

export function installRequestTrace({ context, getEvent, bindMain, record, getHelper = () => null, onTransport = () => {}, onChatRename, host = globalThis, now = Date.now }) {
    let disposed = false, sequence = 0;
    const active = new Set(), fingerprints = new Map(), secondarySignals = new WeakSet();
    const salt = globalThis.crypto?.randomUUID?.() || `${Math.random()}-${now()}`;
    const types = context()?.eventTypes || {};
    const log = (stage, status, message, details, owner) => {
        try { record(stage, status, message, details, owner); } catch { /* Logging cannot affect host execution. */ }
    };
    const snapshotEvent = () => { try { return getEvent(); } catch { return null; } };
    async function fingerprint(payload) {
        if (!globalThis.crypto?.subtle) return null;
        const input = JSON.stringify({ messages: payload.messages, prompt: payload.prompt,
            model: payload.model, source: payload.chat_completion_source });
        try {
            const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '\n' + input));
            return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        } catch { return null; }
    }
    const originalFetch = host.fetch;
    async function wrappedFetch(input, init) {
        const receiver = this || host;
        const forward = args => originalFetch.apply(receiver, args);
        const isRequest = input && typeof input === 'object' && typeof input.clone === 'function' && typeof input.url === 'string';
        const method = String(init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
        if (disposed || method !== 'POST') return forward([input,init]);
        const route = endpointType(isRequest ? input.url : input,host.location);
        if (!route) return forward([input,init]);
        // Both hosts use this relative route before reloading. SillyTavern has
        // no CHAT_RENAMED event and Luker's event arrives after the reload.
        if (route === 'chat-rename') {
            if (!onChatRename) return forward([input,init]);
            let request;
            try {
                if (typeof init?.body === 'string') request = JSON.parse(init.body);
                else if (isRequest && init?.body === undefined) request = await input.clone().json();
            } catch { /* Unsupported rename body. */ }
            const response = await forward([input, init]);
            if (request && response.ok && !disposed) try {
                const result = await response.clone().json();
                if (result?.ok && !result.error) onChatRename(request, result);
            } catch { /* Never interfere with the host's own response. */ }
            return response;
        }
        let signal = init?.signal ?? (isRequest ? input.signal : null);
        let ownRequest = !!signal && (secondarySignals.has(signal) || !!secondaryResponse(signal));
        const helper = getHelper();
        const local = route === 'chat-backend' || route === 'text-backend';
        if (!local && !ownRequest && !hasActiveSecondary() && !(helper && route === 'chat-api')) return forward([input,init]);
        let snapshot = !ownRequest && local ? snapshotEvent() : null;
        if (!helper && !ownRequest && !snapshot?.run && !hasActiveSecondary()) return forward([input,init]);
        const started = now(), requestNumber = ++sequence, requestId = `请求 ${requestNumber}`;
        let evidence = {};
        if (helper) try {
            const stack = new Error().stack;
            evidence = { ...callerEvidence(stack), ...helper.evidence(stack) };
        } catch { /* Optional diagnostics. */ }
        let nextArgs = [input, init], details = { requestId, requestNumber, endpointType: route, ...evidence };
        let transportEvent = null;
        try {
            const bodyText = typeof init?.body === 'string' ? init.body
                : init?.body === undefined && isRequest ? await input.clone().text() : null;
            if (typeof bodyText !== 'string' || bodyText.length > MAX_BODY) throw new Error('unsupported');
            const payload = JSON.parse(bodyText);
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('unsupported');
            if (!ownRequest) {
                const matched = secondarySignal(payload);
                if (matched !== undefined) {
                    ownRequest = true;
                    signal = matched;
                    snapshot = null;
                } else if (route === 'external' || (!helper && !snapshot?.run)) return forward([input,init]);
            }
            if (ownRequest && TOOL_KEYS.some(key => Object.hasOwn(payload, key))) {
                for (const key of TOOL_KEYS) delete payload[key];
                nextArgs = [input, { ...init, body: JSON.stringify(payload) }];
            }
            details.model = safeModel(payload.model);
            details.generationType = requestGenerationType(payload) || 'unknown';
            const background = ['quiet', 'impersonate', 'first_message'].includes(details.generationType);
            const containsEvent = snapshot?.injection && inspectPrompt(payload,snapshot.injection,snapshot.event?.content).found;
            const finalHook = route === 'chat-backend' ? types.CHAT_COMPLETION_SETTINGS_READY : types.TEXT_COMPLETION_SETTINGS_READY;
            const primary = local && !ownRequest && ownsTransport(snapshot,payload,signal,finalHook,containsEvent);
            if (background && containsEvent && stripOwnedInjection(payload,snapshot.injection))
                nextArgs = [input,{ ...init,body:JSON.stringify(payload) }];
            details.requestRole = ownRequest ? 'secondary' : background ? 'background' : primary ? 'foreground' : 'unknown';
            if (primary && bindMain && snapshot.forced && !snapshot.run.cycleKey && snapshotEvent()?.run === snapshot.run) {
                bindMain(snapshot.run);
                snapshot = snapshotEvent();
            }
            let hash;
            if (helper && !ownRequest) {
                const identity = JSON.parse(bodyText);
                if (snapshot?.injection) stripOwnedInjection(identity, snapshot.injection);
                hash = await fingerprint(identity);
            }
            // Never place a newly selected card's event into an earlier card's asynchronous request.
            const current = !ownRequest && local ? snapshotEvent() : null;
            const sameChat = Boolean(snapshot && current && snapshot.metadata === current.metadata && snapshot.owner === current.owner);
            const stableEvent = sameChat && snapshot?.run === current?.run && snapshot?.injection === current?.injection;
            if (hash && sameChat) {
                const key = current.owner + ':' + hash, previous = fingerprints.get(key);
                if (previous && started - previous.time < 60000) {
                    details.samePayloadAs = previous.id; details.samePayloadCount = previous.count + 1;
                    log('重复发送线索', 'warn', '最近一分钟内相同生成内容再次发送。可能是重试或重新生成，不能仅凭此认定某个插件有问题。',
                        { ...details }, current.owner);
                }
                fingerprints.set(key, { id: requestId, time: started, count: details.samePayloadCount || 1 });
                if (fingerprints.size > 100) fingerprints.delete(fingerprints.keys().next().value);
            }
            details.forceInjection = Boolean(primary && current?.enabled && current.forced && stableEvent && current.injection);
            details.injectionTarget = 'none';
            if (!disposed && details.forceInjection) {
                details.changed = forcePayload(payload, current.injection);
                details.eventPresent = inspectPrompt(payload, current.injection, current.event?.content).found;
                if (primary && details.eventPresent) transportEvent = current;
                details.injectionTarget = Array.isArray(payload.messages) || Array.isArray(payload.prompt) ? 'system' : 'prompt-prefix';
                if (details.changed) nextArgs = [input, { ...(init || {}), body: JSON.stringify(payload) }];
                log('实际请求强制注入', details.eventPresent ? 'success' : 'warn', details.eventPresent
                    ? '已将当前聊天的待用事件放入此实际生成请求。调用链中的插件是来源候选，不等于干扰者。'
                    : '请求格式或内容无法安全整理；不阻断请求，不虚报注入成功。', details, current.owner);
            } else log('实际生成请求', 'info', sameChat ? '记录实际发送：当前没有待用事件或强制模式未开启。'
                : '读取期间聊天或事件已切换，不把其他聊天的新事件加入此请求。', details, snapshot?.owner);
        } catch {
            log('实际请求检查', 'warn', '请求体格式不受支持，原样发送。未记录正文、URL、请求头或原始错误。', details, snapshot?.owner);
        }
        if (!helper && !transportEvent && !ownRequest) return forward(nextArgs);
        const secondary = ownRequest ? secondaryResponse(signal) : null;
        active.add(requestId);
        const transport = phase => { if (transportEvent) try { onTransport(transportEvent, phase, details); } catch { /* Optional lifecycle observer. */ } };
        transport('start');
        log('实际请求开始', 'info', '开始等待此请求的响应头；实际请求编号可与生成通知区分。', { ...details, activeRequests: active.size }, snapshot?.owner);
        try {
            const response = await forward(nextArgs);
            if (ownRequest) noteStatus(signal, response.status);
            log('实际请求响应', response.ok ? 'success' : 'warn', response.ok ? '已收到响应头，等待正文读取结果。' : '接口返回 HTTP ' + response.status + '，本次请求未成功。',
                { ...details, httpStatus: response.status, durationMs: Math.max(0, now() - started), outcome: 'response' }, snapshot?.owner);
            if (!response.ok) { active.delete(requestId); transport('failed'); return response; }
            const bodyFinished = (ok, reason) => {
                active.delete(requestId);
                if (disposed) return;
                log('实际请求正文完成', ok ? 'success' : 'warn', ok ? '调用方已读取完整模型响应。正文完成与宿主通知分别记录。'
                    : bodyFailureMessages[reason] || '未识别响应结构，等待酒馆确认正文楼层。',
                    { ...details, bodyReason: reason, httpStatus: response.status, durationMs: Math.max(0, now() - started), outcome: ok ? 'complete' : 'incomplete', activeRequests: active.size }, snapshot?.owner);
                transport(ok ? 'complete' : reason === 'unrecognized-body' ? 'unknown' : 'failed');
            };
            try { return observeResponse(response, bodyFinished, secondary); }
            catch { bodyFinished(false, 'unobservable'); return response; }
        } catch (error) {
            log('实际请求失败', 'error', error?.name === 'AbortError' ? '收到响应头前，请求已取消。' : '收到响应头前，请求发生错误。',
                { ...details, durationMs: Math.max(0, now() - started), outcome: error?.name === 'AbortError' ? 'aborted' : 'network-error' }, snapshot?.owner);
            active.delete(requestId); transport('failed'); throw error;
        }
    }
    if (typeof originalFetch === 'function') {
        try { host.fetch = wrappedFetch; } catch { /* A host can expose a read-only transport. */ }
    }
    if (host.fetch !== wrappedFetch) log('传输层诊断', 'warn', '无法监听页面请求，继续使用酒馆生成事件。传输层补写、空流恢复及聊天改名跟踪不可用。', {});
    return { markSecondary(signal) { if (signal && typeof signal === 'object') secondarySignals.add(signal); }, dispose() {
        disposed = true;
        try { if (host.fetch === wrappedFetch) host.fetch = originalFetch; } catch { /* A locked wrapper stays in pass-through mode. */ }
        fingerprints.clear();
    } };
}
