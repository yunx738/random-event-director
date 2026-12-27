import { connectionConfig, validateConnection } from './connections.js';
import { requireHeader } from './headers.js';
import { markSecondaryPayload, releaseSecondary, statusFor } from './request-isolation.js';
import { GenerationError } from './generation-errors.js';
import { connectionPayload, completionPayload, sendModelList, sendCompletion } from './secondary-transport.js';
import { readSecondaryResponse } from './secondary-response.js';

export async function requestModels(ctx, connection, signal, fetchImpl) {
    const own = connectionConfig(connection);
    const payload = connectionPayload(own);
    if (/\r|\n/.test(own.apiKey)) throw new Error('API 密钥不能包含换行');
    const controller = new AbortController(), abort = () => controller.abort();
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
    try {
        const data = await sendModelList(ctx, payload, own.isolatedEnvironment, controller.signal, fetchImpl);
        controller.signal.throwIfAborted();
        if (data?.error || !Array.isArray(data?.data)) throw new Error();
        const models = [...new Set(data.data.map(model => model?.id).filter(id =>
            typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id)))].sort();
        if (!models.length) throw new Error('empty');
        return models;
    } catch (e) {
        signal?.throwIfAborted();
        if (timedOut) throw new Error('拉取模型超时，请稍后重试；也可以手动填写模型 ID。');
        if (e instanceof GenerationError) throw e;
        if (e.message === 'empty') throw new Error('接口未返回可用模型，请手动填写模型 ID。');
        throw new Error('拉取模型失败，请检查副 API 地址和密钥；接口需支持模型列表，也可以手动填写模型 ID。');
    } finally {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
    }
}

export async function requestPool(ctx, messages, settings, signal, connection = {}, onProgress = () => {}, kind) {
    const own = connectionConfig(connection);
    // Headers supply text through the caller's messages, never generation parameters.
    // Validate a selected native reference, but do not pass it to the host request converter.
    try { validateConnection(own); }
    catch (error) { throw new GenerationError('connection-config', '副 AI 连接配置有误', { detail: error.message }); }
    if (kind !== 'refinement') requireHeader(settings.headerPreset);
    signal.throwIfAborted();
    const outbound = completionPayload(own, messages);
    const response = markSecondaryPayload(outbound, signal, !own.isolatedEnvironment);
    if (outbound.stream && !own.isolatedEnvironment) {
        // A server may send a single JSON document even with a streaming content type.
        // Keep it only for this call, never as part of chat or diagnostics.
        response.onDocument = value => { response.document = value; };
    }
    try {
        const result = await sendCompletion(ctx, outbound, own.isolatedEnvironment, signal, onProgress, kind);
        return await readSecondaryResponse(result, response, signal, onProgress, kind);
    } catch (e) {
        if (e instanceof GenerationError) throw e;
        const message = String(e?.message || (typeof e === 'string' ? e : ''));
        const status = [e?.status, e?.statusCode, e?.response?.status,
            message.match(/\b(?:HTTP(?: status)?|upstream status|Got response status|error code|status code)\s*:?\s*([45]\d\d)\b/i)?.[1],
            message.match(/^\s*([45]\d\d)\b/)?.[1], statusFor(signal)].map(Number)
            .find(n => Number.isInteger(n) && n >= 400 && n <= 599);
        const httpStatus = status;
        const safe = own.apiKey ? message.replaceAll(own.apiKey, '[已隐藏]') : message;
        const detail = /<(!doctype|html|body)\b/i.test(safe) ? '接口返回网页错误页。' :
            safe.replace(/(?:Bearer\s+|sk-)[^\s"']+/gi, '[已隐藏]').slice(0, 300);
        if (httpStatus === 408 || httpStatus === 504 || httpStatus === 522 || httpStatus === 524 || e?.name === 'TimeoutError'
            || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(e?.code ?? e?.cause?.code)
            || !httpStatus && /^(?:timeout|request timeout|gateway timeout|request timed out)\b/i.test(message)) {
            throw new GenerationError('timeout', '副 AI 请求超时', { detail, httpStatus });
        }
        if (e?.name === 'AbortError' || /^Generation was aborted\.?$/i.test(message)) {
            // Only the local signal can confirm that we cancelled this request.
            throw new GenerationError(signal.aborted ? 'cancelled' : 'request', '副 AI 请求已中止', { detail, httpStatus });
        }
        if (e instanceof SyntaxError) {
            throw new GenerationError('invalid-api-response', '副 AI 接口响应不是有效的 JSON', { httpStatus });
        }
        throw new GenerationError('request', '副 AI 请求失败', { detail, httpStatus });
    } finally {
        delete response.onDocument;
        delete response.document;
        releaseSecondary(signal, response);
    }
}

export function completionPresets(ctx, api = ctx.mainApi) {
    const names = ctx.getPresetManager?.(api)?.getPresetList?.()?.preset_names;
    return (Array.isArray(names) ? names : Object.keys(names || {})).filter(n => typeof n === 'string').sort();
}
