import test from 'node:test';
import assert from 'node:assert/strict';
import { requestModels, requestPool } from '../api.js';
import { prepareStoryVectors, rankStoryVectors, testStoryVectors, validateStoryVectors } from '../story-vectors.js';

const ctx = { getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' }) };
const own = { mode: 'independent', endpoint: 'https://models.invalid/v1/chat/completions', apiKey: 'test-model-key' };
test('模型列表：使用独立地址密钥，不需要模型 ID，去重并忽略异常数据', async () => {
    const result = await requestModels(ctx, own, undefined, async (url, options) => {
        assert.equal(url, '/api/backends/chat-completions/status');
        assert.equal(options.headers['X-CSRF-Token'], 'test-csrf');
        assert.deepEqual(JSON.parse(options.body), { chat_completion_source: 'custom', custom_url: 'https://models.invalid/v1',
            custom_include_headers: JSON.stringify({ Authorization: 'Bearer test-model-key' }) });
        return { ok: true, json: async () => ({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'z-model' }, { id: '' }, { id: '\nmalformed' }, { id: 'x'.repeat(201) }, {}, null] }) };
    });
    assert.deepEqual(result, ['a-model', 'z-model']);
});
test('模型列表：无密钥时显式覆盖酒馆原有 Authorization', async () => {
    await requestModels(ctx, { ...own, apiKey: '' }, undefined, async (_url, options) => {
        assert.equal(JSON.parse(JSON.parse(options.body).custom_include_headers).Authorization, '');
        return { ok: true, json: async () => ({ data: [{ id: 'local-model' }] }) };
    });
});
test('模型列表：接口失败不泄露密钥，空列表允许手动填写', async () => {
    for (const data of [{ error: true }, { models: [] }]) {
        await assert.rejects(requestModels(ctx, own, undefined, async () => ({ ok: true, json: async () => data })), /拉取模型失败/);
    }
    await assert.rejects(requestModels(ctx, own, undefined, async () => { throw new Error(own.apiKey); }), e => !e.message.includes(own.apiKey));
    await assert.rejects(requestModels(ctx, own, undefined, async () => ({ ok: true, json: async () => ({ data: [] }) })), /未返回可用模型/);
});
test('模型列表：旧连接标识不阻止用独立草稿拉取，不回退到主连接', async () => {
    const migrated = { ...own, mode: 'current' };
    const models = await requestModels(ctx, migrated, undefined, async (url, options) => {
        assert.equal(url, '/api/backends/chat-completions/status');
        assert.deepEqual(JSON.parse(options.body), { chat_completion_source: 'custom', custom_url: 'https://models.invalid/v1',
            custom_include_headers: JSON.stringify({ Authorization: 'Bearer test-model-key' }) });
        return { ok: true, json: async () => ({ data: [{ id: 'draft-model' }] }) };
    });
    assert.deepEqual(models, ['draft-model']);
    assert.equal(migrated.mode, 'current');
});
test('模型列表：拒绝错误配置，取消后不返回旧结果', async () => {
    const noFetch = () => { assert.fail('不得发起请求'); };
    await assert.rejects(requestModels(ctx, { mode: 'current' }, undefined, noFetch), /完整/);
    await assert.rejects(requestModels(ctx, { ...own, endpoint: '' }, undefined, noFetch), /完整/);
    await assert.rejects(requestModels(ctx, { ...own, apiKey: 'a\nb' }, undefined, noFetch), /换行/);
    const controller = new AbortController();
    await assert.rejects(requestModels(ctx, own, controller.signal, async () => {
        controller.abort(); return { ok: true, json: async () => ({ data: [{ id: 'old' }] }) };
    }), { name: 'AbortError' });
});

const isolated = { ...own, model: 'worker-model', isolatedEnvironment: true };
function stubWorkers(t) {
    const original = globalThis.Worker, instances = [];
    globalThis.Worker = class {
        constructor(url) { this.url = url; this.stops = 0; instances.push(this); }
        postMessage(message) { this.message = structuredClone(message); }
        reply(data) { this.onmessage({ data }); }
        terminate() { this.stops++; }
    };
    t.after(() => {
        if (original === undefined) delete globalThis.Worker;
        else globalThis.Worker = original;
    });
    return instances;
}

test('独立环境：模型与生成各用一个 Worker，传递宿主请求头、精炼结束原因和流式进度', async t => {
    const workers = stubWorkers(t), progress = [];
    const status = requestModels(ctx, isolated, undefined, () => assert.fail('不应走页面请求'));
    const probe = workers[0];
    assert.ok(probe.url.pathname.endsWith('/isolated-worker.js'));
    assert.equal(probe.message.action, 'status');
    assert.equal(new Headers(probe.message.headers).get('X-CSRF-Token'), 'test-csrf');
    assert.equal(probe.message.payload.custom_url, 'https://models.invalid/v1');
    assert.deepEqual(JSON.parse(probe.message.payload.custom_include_headers), { Authorization: 'Bearer test-model-key' });
    probe.reply({ result: { data: [{ id: isolated.model }] } });
    assert.deepEqual(await status, [isolated.model]);
    const messages = [{ role: 'user', content: '精炼' }];
    const result = requestPool(ctx, messages, {}, new AbortController().signal, isolated, n => progress.push(n), 'refinement');
    const generation = workers[1];
    assert.equal(generation.message.action, 'generate');
    assert.equal(generation.message.includeFinish, true);
    assert.deepEqual(generation.message.payload.messages, messages);
    assert.equal(generation.message.payload.stream, true);
    generation.reply({ progress: 2 });
    generation.reply({ result: { content: '节选', finish_reason: 'length' } });
    assert.deepEqual(await result, { content: '节选', truncated: true });
    assert.deepEqual(progress, [2]);
    assert.deepEqual(workers.map(worker => worker.stops), [1, 1]);
});

test('独立环境：取消和 Worker 故障均终止当前实例，不切换到页面服务或重发', async t => {
    const workers = stubWorkers(t);
    let pageRequests = 0;
    const host = { ...ctx, ChatCompletionService: { sendRequest() { pageRequests++; } } };
    const controller = new AbortController();
    const settings = { headerPreset: { nativePresetName: 'test' } };
    const pending = requestPool(host, [], settings, controller.signal, isolated);
    controller.abort();
    await assert.rejects(pending, { reason: 'cancelled' });
    const failed = requestPool(host, [], settings, new AbortController().signal, isolated);
    workers[1].onerror();
    await assert.rejects(failed, { reason: 'unsupported-host' });
    assert.deepEqual(workers.map(worker => worker.stops), [1, 1]);
    assert.equal(pageRequests, 0);
});

const vectors = { endpoint: 'https://vectors.invalid/v1/', model: 'test-embedding', apiKey: 'test-vector-key' };
const vectorReply = data => ({ ok: true, json: async () => ({ data }) });
test('向量连接：可用基础地址或完整端点，测试只发固定文本，密钥可选且不带酒馆凭据', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push({ url, ...options });
        return vectorReply([{ embedding: [2, 3, 4] }]);
    });
    assert.equal(await testStoryVectors(vectors), 3);
    assert.equal(await testStoryVectors({ ...vectors, endpoint: vectors.endpoint + 'embeddings/', apiKey: '' }), 3);
    assert.equal(calls.length, 2);
    for (const call of calls) {
        assert.equal(call.url, vectors.endpoint + 'embeddings');
        assert.equal(call.credentials, 'omit');
        assert.equal(call.redirect, 'error');
        assert.deepEqual(JSON.parse(call.body), { model: vectors.model, input: ['初月向量连接测试'] });
    }
    assert.deepEqual(calls[0].headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + vectors.apiKey });
    assert.deepEqual(calls[1].headers, { 'Content-Type': 'application/json' });
    for (const invalid of [{ endpoint: 'file:///bad' }, { endpoint: 'https://user:key@vectors.invalid' }, { endpoint: '/v1' },
        { endpoint: 'javascript:void(0)' }, { endpoint: vectors.endpoint + '#secret' },
        { endpoint: vectors.endpoint + '?key=secret' }, { apiKey: 'a\nb' }, { model: ' ' }]) {
        assert.throws(() => validateStoryVectors({ ...vectors, ...invalid }));
    }
});

test('向量索引：按文本去重分批，调整编号可复用，按模型和端点区分，乱序返回按余弦相似度排序', async t => {
    const inputs = [], progress = [];
    const parts = Array.from({ length: 9 }, (_, id) => ({ id, text: String(id) + '句'.repeat(1599) }));
    parts.push({ id: 10, text: parts[0].text });
    t.mock.method(globalThis, 'fetch', async (_, options) => {
        const { input } = JSON.parse(options.body);
        inputs.push(input);
        return vectorReply(input.map((s, index) => ({ index, embedding: s === '近况' ? [4, 0]
            : s.startsWith('2') ? [1, 0] : [20, 20] })).reverse());
    });
    await prepareStoryVectors(vectors, parts, undefined, (done, total) => progress.push([done, total]));
    assert.deepEqual(progress, [[0, 10], [5, 10], [9, 10], [10, 10]]);
    assert.deepEqual(inputs.map(a => a.length), [4, 4, 1]);
    const alternate = parts.map(({ id, text }) => ({ id: id + 100, text }));
    const ranked = await rankStoryVectors(vectors, alternate, '近况');
    assert.equal(ranked[0].id, 102);
    assert.equal(ranked[0].score, 1);
    assert.ok(Math.abs(ranked[1].score - Math.SQRT1_2) < 1e-6);
    await rankStoryVectors(vectors, parts, '近况');
    assert.deepEqual(inputs.slice(3), [['近况'], ['近况']]);
    await prepareStoryVectors(vectors, [parts[0], { id: 1, text: '已编辑' }]);
    await prepareStoryVectors({ ...vectors, model: 'other' }, [parts[0]]);
    await prepareStoryVectors({ ...vectors, endpoint: 'https://two.invalid' }, [parts[0]]);
    assert.deepEqual(inputs.slice(5), [['已编辑'], [parts[0].text], [parts[0].text]]);
});

test('向量接口：拒绝异常向量和重复编号，错误不带密钥或原文，取消后不继续请求', async t => {
    const controller = new AbortController();
    const secret = '不应出现在错误里的玩家正文';
    const parts = Array.from({ length: 10 }, (_, id) => ({ id, text: secret + id }));
    let result, calls = 0, requestSignal;
    t.mock.method(globalThis, 'fetch', async (_, options) => { calls++; requestSignal = options.signal; return result(); });
    for (const bad of [[], [{ embedding: [0, 0] }], [{ embedding: ['1', 0] }], [{ embedding: [NaN] }]]) {
        result = () => vectorReply(bad);
        await assert.rejects(testStoryVectors(vectors), /有效向量/);
    }
    result = () => vectorReply([{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }]);
    await assert.rejects(prepareStoryVectors(vectors, parts.slice(0, 2)), /有效向量/);
    result = () => vectorReply([{ embedding: [1] }, { embedding: [1, 2] }]);
    await assert.rejects(prepareStoryVectors(vectors, parts.slice(0, 2)), /维度/);
    result = () => { throw new Error(vectors.apiKey + secret); };
    await assert.rejects(prepareStoryVectors(vectors, parts), err => !err.message.includes(secret) && !err.message.includes(vectors.apiKey));
    calls = 0;
    result = () => { controller.abort(); return vectorReply([]); };
    await assert.rejects(prepareStoryVectors(vectors, parts, controller.signal), { name: 'AbortError' });
    assert.equal(requestSignal.aborted, true);
    await assert.rejects(rankStoryVectors(vectors, parts, secret, controller.signal), { name: 'AbortError' });
    assert.equal(calls, 1);
});
