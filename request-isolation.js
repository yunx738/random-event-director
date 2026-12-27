const TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue', 'append', 'quiet', 'impersonate', 'first_message']);
const secondaryPayloads = new WeakSet();
const secondaryResponses = new WeakMap();
const activeRequests = new Map();
export const TOOL_KEYS = ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call'];
const statusBySignal = new WeakMap();
export function noteStatus(signal, status) {
    if (signal && status >= 400 && status <= 599) statusBySignal.set(signal, status);
}
export function statusFor(signal) { return statusBySignal.get(signal); }
export function markSecondaryPayload(payload, signal, page = true) {
    secondaryPayloads.add(payload);
    // A batch can reuse the same signal for several requests. Start fresh each time.
    const response = { toolCall: false };
    if (signal) {
        statusBySignal.delete(signal);
        secondaryResponses.set(signal, response);
        if (page) activeRequests.set(signal,{url:payload.custom_url, model:payload.model, messages:payload.messages});
    }
    return response;
}
export function releaseSecondary(signal, response) {
    if (secondaryResponses.get(signal) !== response) return;
    activeRequests.delete(signal);
    secondaryResponses.delete(signal);
}
export function hasActiveSecondary() { return activeRequests.size > 0; }
// Request and AbortSignal.any() create a new signal. Compare only live calls,
// without adding a tag, credentials or a cache of prior prompts to the wire.
function sameContent(source, value) {
    if (source === value) return true;
    if (typeof source === 'string') return source.includes('\\') && source.replace(/\\([{}])/g,'$1') === value;
    return Array.isArray(source) && Array.isArray(value) && value.length === source.length &&
        source.every((part,i) => part?.type === value[i]?.type && (part?.type === 'text'
            ? sameContent(part.text,value[i].text) : JSON.stringify(part) === JSON.stringify(value[i])));
}
export function secondarySignal(payload) {
    if (!activeRequests.size || payload?.chat_completion_source !== 'custom' || !Array.isArray(payload.messages)) return;
    let found;
    for (const [signal, own] of activeRequests) {
        if (own.url !== payload.custom_url || own.model !== payload.model ||
            own.messages.length !== payload.messages.length || !own.messages.every((row,i) =>
                row.role === payload.messages[i]?.role && sameContent(row.content,payload.messages[i]?.content))) continue;
        // Identical concurrent calls are both secondary. Never bind either
        // response body to the wrong controller when their signals were lost.
        if (found) return null;
        found = signal;
    }
    return found;
}
export function secondaryResponse(signal) { return secondaryResponses.get(signal); }
export function hasToolCall(value) {
    const choice = value?.choices?.[0];
    return !!(choice?.delta?.tool_calls?.length || choice?.message?.tool_calls?.length || value?.tool_calls?.length
        || choice?.finish_reason === 'tool_calls' || value?.state?.finishReason === 'tool_calls'
        || value?.finish_reason === 'tool_calls' || value?.toolCall === true);
}
export function isSecondaryPayload(payload) { return secondaryPayloads.has(payload) || secondarySignal(payload) !== undefined; }
export function requestGenerationType(payload) {
    if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, 'type')) return null;
    // Native Chat Completion includes an undefined type for Generate()'s ordinary reply.
    if (payload.type === undefined) return 'normal';
    return TYPES.has(payload.type) ? payload.type : null;
}
export function eventGenerationType(args) {
    for (const value of args) {
        if (typeof value === 'string' && TYPES.has(value)) return value;
        if (value && typeof value === 'object' && TYPES.has(value.type)) return value.type;
    }
    return undefined;
}

// A separate extension can also send a request labelled "normal". Accept
// a wire copy only when it belongs to the live generation. A transport
// fallback is still needed on older hosts without final request hooks.
const mainBodies = new WeakMap();
function bodyKey(payload, injection) {
    const data = {messages:payload.messages, prompt:payload.prompt};
    if (injection) stripOwnedInjection(data,injection);
    const rows = data.messages ?? data.prompt;
    if (!rows?.length) return;
    const text = typeof rows === 'string' ? rows.trim() : JSON.stringify(rows.map(row => [row?.role,row?.content]));
    // Retain a local comparison key, never the prompt or the API parameters.
    if (!text) return;
    let a = 0, b = 0;
    for (let i = 0; i < text.length; i++) {
        a = Math.imul(a,31) + text.charCodeAt(i) | 0;
        b = Math.imul(b,131) + text.charCodeAt(i) | 0;
    }
    return [text.length,a,b].join('/');
}
export function markMainBody(run,payload,injection) {
    const key = bodyKey(payload,injection);
    if (key) mainBodies.set(run,key);
}
export function matchesMainType(run,payload) {
    if (!run || run.completed || run.stopped || run.signal?.aborted) return false;
    const type = requestGenerationType(payload);
    if (!type) return !Object.hasOwn(payload,'type') || payload.type == null;
    return type === run.type || !!run.retryTypes?.has(type);
}
export function ownsTransport(event,payload,signal,hasFinalHook,containsEvent) {
    if (!event?.forced || !matchesMainType(event.run,payload)) return false;
    const {run,injection} = event;
    if (containsEvent || (signal && signal === run.signal)) return true;
    if (mainBodies.has(run)) return bodyKey(payload,injection) === mainBodies.get(run);
    return !hasFinalHook && (requestGenerationType(payload) != null || !run.overlapped);
}

// Remove only our frozen, exact injection. Never clear another extension's prompt or rewrite the pool.
export function stripOwnedInjection(payload, injection) {
    if (!injection || !payload || typeof payload !== 'object') return false;
    let changed = false;
    const strip = text => {
        if (typeof text !== 'string' || !text.includes(injection)) return text;
        changed = true; return text.split(injection).join('');
    };
    for (const key of ['messages', 'prompt']) {
        if (typeof payload[key] === 'string') { const next = strip(payload[key]); if (next !== payload[key]) payload[key] = next; }
        else if (Array.isArray(payload[key])) {
            const before = changed;
            // Extensions can share arrays with a main request. Detach before changing this request only.
            const rows = payload[key].map(row => row && typeof row === 'object' ? { ...row,
                ...(Array.isArray(row.content) ? { content: row.content.map(part => part && typeof part === 'object' ? { ...part } : part) } : {}) } : row);
            let rowChanged = false;
            for (let i = rows.length - 1; i >= 0; i--) {
                const row = rows[i];
                if (!row || typeof row !== 'object') continue;
                if (typeof row.content === 'string') {
                    const before = row.content; row.content = strip(before);
                    if (before !== row.content) { rowChanged = true; if (!row.content.trim()) rows.splice(i, 1); }
                } else if (Array.isArray(row.content)) {
                    let removed = false;
                    for (let j = row.content.length - 1; j >= 0; j--) {
                        const part = row.content[j];
                        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
                        const before = part.text; part.text = strip(before);
                        if (before !== part.text) { rowChanged = true; if (!part.text.trim()) { row.content.splice(j, 1); removed = true; } }
                    }
                    if (removed && !row.content.length) rows.splice(i, 1);
                }
            }
            if (rowChanged || changed !== before) payload[key] = rows;
        }
    }
    return changed;
}
