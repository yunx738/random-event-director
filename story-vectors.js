import { storyPromptKey } from './story-worldbook.js';

function connection(config = {}) {
    const model = String(config.model || '').trim();
    const key = String(config.apiKey || '').trim();
    let url;
    try { url = new URL(config.endpoint); } catch { throw new Error('请填写完整的向量 API 地址，例如 https://example.com/v1'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('向量 API 地址须为 HTTP/HTTPS 地址，密钥请单独填写');
    }
    if (!model) throw new Error('请填写向量模型 ID');
    if (/[\r\n]/.test(key)) throw new Error('向量 API 密钥不能包含换行');
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|embeddings)$/, '') + '/embeddings';
    return { endpoint: url.href, model, key };
}

export function validateStoryVectors(config) { connection(config); }

function normalized(values) {
    if (!Array.isArray(values) || !values.length || !values.every(Number.isFinite)) return;
    const length = Math.sqrt(values.reduce((sum, n) => sum + n * n, 0));
    if (length > 0 && Number.isFinite(length)) return Float32Array.from(values, n => n / length);
}

async function embed({ endpoint, model, key }, input, signal) {
    signal?.throwIfAborted();
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    // Older mobile WebViews support AbortController but not AbortSignal.any().
    const controller = new AbortController(), cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 30000);
    let result, response;
    try {
        response = await fetch(endpoint, {
            method: 'POST', headers, body: JSON.stringify({ model, input }),
            credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
            signal: controller.signal,
        });
        if (response.ok) result = await response.json();
    } catch {
        // Neither provider error bodies nor fetch errors are safe to show or log.
        signal?.throwIfAborted();
        throw new Error(controller.signal.aborted ? '向量请求超时' : '向量连接失败，请检查地址及服务是否允许浏览器跨域访问');
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
    signal?.throwIfAborted();
    if (!response.ok) throw new Error('向量请求失败，HTTP ' + response.status);
    const invalid = () => new Error('向量接口未返回与输入一一对应的有效向量');
    if (result?.error || !Array.isArray(result?.data) || result.data.length !== input.length) throw invalid();
    const vectors = [];
    for (const [i, item] of result.data.entries()) {
        const at = item?.index ?? i;
        const vector = normalized(item?.embedding);
        if (!Number.isInteger(at) || at < 0 || at >= input.length || vectors[at] || !vector) throw invalid();
        vectors[at] = vector;
    }
    return vectors;
}

export async function testStoryVectors(config, signal) {
    const [vector] = await embed(connection(config), ['初月向量连接测试'], signal);
    return vector.length;
}

// No credentials, titles, chat text or source passages in either cache.
// Rebuilding an edited card embeds only changed passages.
async function cacheKey({ endpoint, model }, text) {
    const source = JSON.stringify([endpoint, model, text]);
    if (!globalThis.crypto?.subtle) return storyPromptKey(source);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function openCache() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('random-event-director-vectors', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('vectors');
        request.onsuccess = () => resolve(request.result);
        request.onerror = request.onblocked = () => reject();
    });
}

function accessCache(db, keys, vectors) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction('vectors', vectors ? 'readwrite' : 'readonly');
        const store = tx.objectStore('vectors');
        const requests = keys.map((key, i) => vectors ? store.put(vectors[i], key) : store.get(key));
        tx.oncomplete = () => resolve(requests.map(request => request.result));
        tx.onabort = () => reject();
    });
}

// Browsers with blocked storage or an exhausted quota can still reuse this page's vectors.
const session = new Map();
function saveSession(keys, vectors) {
    keys.forEach((key, i) => session.set(key, vectors[i]));
    while (session.size > 2048) session.delete(session.keys().next().value);
}

async function passageVectors(config, parts, signal, onProgress) {
    signal?.throwIfAborted();
    const keys = await Promise.all(parts.map(part => cacheKey(config, part.text)));
    const db = globalThis.indexedDB ? await openCache().catch(() => null) : null;
    try {
        const unique = [...new Set(keys)];
        const cached = db ? await accessCache(db, unique).catch(() => []) : [];
        signal?.throwIfAborted();
        const found = new Map(unique.map((key, i) => [key, session.get(key) ?? cached[i]]));
        const missing = new Map();
        let done = 0, dimension;
        const checkDimension = vector => {
            dimension ??= vector.length;
            if (vector.length !== dimension) throw new Error('向量维度与索引不一致，请检查向量模型');
        };
        keys.forEach((key, i) => {
            if (found.get(key) instanceof Float32Array) { checkDimension(found.get(key)); done++; }
            else if (missing.has(key)) missing.get(key).count++;
            else missing.set(key, { key, text: parts[i].text, count: 1 });
        });
        onProgress?.(done, parts.length);
        const pending = [...missing.values()];
        for (let start = 0; start < pending.length;) {
            // Keep both the number of inputs and the combined text small for compatible providers.
            const batch = [];
            let size = 0;
            while (start < pending.length && batch.length < 8) {
                const item = pending[start];
                if (!item.text?.trim() || item.text.length > 6400) throw new Error('向量分片为空或过长');
                if (size + item.text.length > 6400) break;
                size += item.text.length;
                batch.push(item);
                start++;
            }
            const vectors = await embed(config, batch.map(item => item.text), signal);
            vectors.forEach(checkDimension);
            const ids = batch.map(item => item.key);
            if (db) await accessCache(db, ids, vectors).catch(() => saveSession(ids, vectors));
            else saveSession(ids, vectors);
            signal?.throwIfAborted();
            batch.forEach(({ key, count }, i) => { found.set(key, vectors[i]); done += count; });
            onProgress?.(done, parts.length);
        }
        signal?.throwIfAborted();
        return keys.map(key => found.get(key));
    } finally { db?.close(); }
}

export async function prepareStoryVectors(config, parts, signal, onProgress) {
    await passageVectors(connection(config), parts, signal, onProgress);
}

export async function rankStoryVectors(config, parts, query, signal, onProgress) {
    signal?.throwIfAborted();
    if (!parts.length || !query?.trim()) return [];
    const own = connection(config);
    const vectors = await passageVectors(own, parts, signal, onProgress);
    // The current story is a transient query, never a cached passage.
    const [needle] = await embed(own, [query], signal);
    return vectors.map((vector, i) => {
        if (needle.length !== vector.length) throw new Error('向量维度与索引不一致，请检查向量模型');
        const score = vector.reduce((sum, value, j) => sum + value * needle[j], 0);
        return { id: parts[i].id, score: Math.min(1, Math.max(-1, score)) };
    }).sort((a, b) => b.score - a.score);
}
