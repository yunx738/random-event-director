import { apiBase } from './connections.js';
import { GenerationError } from './generation-errors.js';
import { TOOL_KEYS } from './request-isolation.js';

const SAMPLING_KEYS = ['presence_penalty', 'frequency_penalty', 'top_p', 'top_k', 'temperature', 'reasoning_effort'];

// Both hosts use the same custom provider wire format. Build only from the
// director's connection, explicitly overriding even an empty Authorization.
export function connectionPayload(own) {
    return { chat_completion_source: 'custom', custom_url: apiBase(own.endpoint),
        custom_include_headers: JSON.stringify({ Authorization: own.apiKey ? `Bearer ${own.apiKey}` : '' }) };
}

export function completionPayload(own, messages) {
    // The server applies these exclusions after page scripts and custom body overrides.
    const excluded = own.excludeSampling ? [...TOOL_KEYS, ...SAMPLING_KEYS] : TOOL_KEYS;
    return { ...connectionPayload(own), custom_exclude_body: JSON.stringify(excluded),
        custom_prompt_post_processing: '', model: own.model, messages, stream: !own.nonStreaming, n: 1,
        ...(own.excludeSampling ? {} : { temperature: 0.8 }) };
}

// Each request owns its worker. Terminating it also stops the fetch and stream reader.
function isolatedRequest(ctx, action, payload, signal, onProgress, kind) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        let worker;
        const finish = (error, result) => {
            signal.removeEventListener('abort', abort);
            worker?.terminate();
            if (error) reject(error);
            else resolve(result);
        };
        const abort = () => finish(signal.reason);
        const unavailable = () => finish(new GenerationError('unsupported-host',
            '初月独立环境不可用，请关闭「启用初月独立环境」并保存后重试'));
        try {
            worker = new Worker(new URL('./isolated-worker.js', import.meta.url));
            worker.onerror = worker.onmessageerror = unavailable;
            worker.onmessage = ({ data }) => {
                if (data.progress != null) return onProgress?.(data.progress);
                const error = data.error;
                if (error) finish(Object.assign(error.name === 'SyntaxError' ? new SyntaxError() : new Error(), error));
                else finish(null, data.result);
            };
            signal.addEventListener('abort', abort, { once: true });
            const headers = Array.from(new Headers(ctx.getRequestHeaders()));
            worker.postMessage({ action, headers, payload, includeFinish: kind === 'refinement' });
        } catch { unavailable(); }
    });
}

export async function sendModelList(ctx, payload, isolated, signal, fetchImpl) {
    if (!ctx.getRequestHeaders) throw new GenerationError('unsupported-host', '此酒馆版本缺少请求服务，请更新 SillyTavern');
    if (isolated) return isolatedRequest(ctx, 'status', payload, signal);
    const response = await (fetchImpl ?? globalThis.fetch)('/api/backends/chat-completions/status', {
        method: 'POST', headers: ctx.getRequestHeaders(), signal, body: JSON.stringify(payload),
    });
    signal.throwIfAborted();
    if (!response.ok) throw new Error();
    return response.json();
}

export function sendCompletion(ctx, payload, isolated, signal, onProgress, kind) {
    if (isolated) return isolatedRequest(ctx, 'generate', payload, signal, onProgress, kind);
    // Use the host service so page-level fetch wrappers continue to see the request.
    const service = ctx.ChatCompletionService;
    if (!service?.sendRequest) throw new GenerationError('unsupported-host', '此酒馆版本缺少独立请求服务，请更新 SillyTavern');
    return service.sendRequest(payload, true, signal);
}
