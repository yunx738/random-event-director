import test from 'node:test';
import assert from 'node:assert/strict';
import { requestPool } from '../api.js';

const valid = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const signal = () => new AbortController().signal;
const own = { mode: 'independent', endpoint: 'https://secondary.invalid/v1', model: 'secondary' };
const settings = { headerPreset: { nativePresetName: 'test' } };
function upstream(payload) {
    const body = { ...payload, ...JSON.parse(payload.custom_include_body || '{}') };
    for (const key of JSON.parse(payload.custom_exclude_body || '[]')) delete body[key];
    if (body.reasoning_effort !== undefined && !valid.includes(body.reasoning_effort)) {
        throw new Error('reasoning_effort must be one of none, minimal, low, medium, high, xhigh, or max');
    }
    return body;
}

test('独立请求不使用酒馆预设转换器，预设的 auto 和输出上限不进入请求', async () => {
    const preset = { reasoning_effort: 'auto', openai_max_tokens: 3000 };
    let sent;
    const ctx = { mainApi: 'openai', onlineStatus: 'connected',
        getPresetManager: () => ({ getCompletionPresetByName: () => preset }),
        ChatCompletionService: {
            presetToGeneratePayload: () => assert.fail('不得转换主连接预设'),
            sendRequest: async payload => { sent = upstream(payload); return { content: 'ok' }; },
        } };
    assert.equal(await requestPool(ctx, [], { ...settings, useCurrentModel: true }, signal(), own), 'ok');
    assert.equal(sent.reasoning_effort, undefined); assert.equal(sent.max_tokens, undefined);
    assert.equal(preset.reasoning_effort, 'auto');
});

test('独立 API 不继承头部预设的任何推理强度', async () => {
    let sent, effort;
    const ctx = { getPresetManager: () => ({ getCompletionPresetByName: () => ({ reasoning_effort: effort }) }),
        ChatCompletionService: { sendRequest: async payload => { sent = upstream(payload); return { content: 'ok' }; } } };
    for (const raw of ['auto', 'min', '', 'invalid', ...valid]) {
        effort = raw;
        await requestPool(ctx, [], settings, signal(), own);
        assert.equal(sent.reasoning_effort, undefined, raw);
    }
});

test('旧主连接配置未确认时阻止生成，保存独立连接后不继承任何主连接推理强度', async () => {
    let effort, sent;
    const ctx = { mainApi: 'openai', onlineStatus: 'connected', ChatCompletionService: {
        presetToGeneratePayload: async (_p, _o, overrides) => ({ chat_completion_source: 'custom', reasoning_effort: effort, ...overrides }),
        sendRequest: async payload => { sent = upstream(payload); return { content: 'ok' }; },
    } };
    await assert.rejects(requestPool(ctx, [], settings, signal(), { ...own, mode: 'current' }), { reason: 'connection-config' });
    assert.equal(sent, undefined);
    for (const raw of ['auto', 'min', 0, 'invalid', ...valid]) {
        effort = raw;
        await requestPool(ctx, [], { ...settings, useCurrentModel: true }, signal(), own);
        assert.equal(sent.reasoning_effort, undefined, String(raw));
        assert.equal(sent.model, own.model);
        assert.equal(sent.custom_url, own.endpoint);
    }
});

test('主连接 YAML 的请求体和排除项不串入副连接，兼容模式保留工具排除项', async () => {
    const originalHost = globalThis.SillyTavern;
    globalThis.SillyTavern = { libs: { yaml: { parse: raw => {
        if (raw === 'reasoning_effort: auto\nkeep: 42') return { reasoning_effort: 'auto', keep: 42 };
        if (raw === '- seed') return ['seed'];
        throw new Error('invalid YAML');
    } } } };
    let sent;
    const ctx = { mainApi: 'openai', onlineStatus: 'connected', ChatCompletionService: {
        presetToGeneratePayload: async (_p, _o, overrides) => ({ chat_completion_source: 'custom',
            custom_include_body: 'reasoning_effort: auto\nkeep: 42', custom_exclude_body: '- seed', ...overrides }),
        sendRequest: async payload => { sent = payload; return { content: 'ok' }; },
    } };
    try {
        await requestPool(ctx, [], settings, signal(), own);
        assert.equal(sent.custom_include_body, undefined);
        const tools = ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call'];
        assert.deepEqual(new Set(JSON.parse(sent.custom_exclude_body)), new Set(tools));
        await requestPool(ctx, [], settings, signal(), { ...own, excludeSampling: true });
        const exclusions = JSON.parse(sent.custom_exclude_body);
        assert.equal(sent.custom_include_body, undefined);
        assert.equal(exclusions.includes('seed'), false);
        for (const key of [...tools, 'reasoning_effort']) assert.ok(exclusions.includes(key), key);
    } finally { globalThis.SillyTavern = originalHost; }
});

test('兼容模式不继承主连接自定义 JSON，原始参数和排除项保持不变', async () => {
    const inherited = { chat_completion_source: 'custom', reasoning_effort: 'auto',
        custom_include_body: '{"reasoning_effort":"high","keep":42}', custom_exclude_body: '["seed"]' };
    let sent;
    const ctx = { mainApi: 'openai', onlineStatus: 'connected', ChatCompletionService: {
        presetToGeneratePayload: async (_p, _o, overrides) => ({ ...inherited, ...overrides }),
        sendRequest: async payload => { sent = upstream(payload); return { content: 'ok' }; },
    } };
    await requestPool(ctx, [], settings, signal(), { ...own, excludeSampling: true });
    assert.equal(sent.reasoning_effort, undefined); assert.equal(sent.keep, undefined);
    assert.equal(sent.custom_include_body, undefined);
    assert.equal(inherited.custom_include_body, '{"reasoning_effort":"high","keep":42}');
    assert.equal(inherited.reasoning_effort, 'auto'); assert.equal(inherited.custom_exclude_body, '["seed"]');
});

test('主连接切换供应商不改变独立请求的协议、推理参数及自定义字段', async () => {
    let sent, source = 'custom', extra = '{"reasoning_effort":"auto","keep":42}';
    const ctx = { mainApi: 'openai', onlineStatus: 'connected',
        getPresetManager: () => ({ getCompletionPresetByName: () => ({ reasoning_effort: 'min' }) }),
        ChatCompletionService: {
            presetToGeneratePayload: async (_p, _o, overrides) => ({ chat_completion_source: source,
                reasoning_effort: source === 'claude' ? 'min' : 'minimal', custom_include_body: extra, ...overrides }),
            sendRequest: async payload => { sent = payload; if (source === 'custom') upstream(payload); return { content: 'ok' }; },
        } };
    await requestPool(ctx, [], settings, signal(), own);
    assert.equal(sent.chat_completion_source, 'custom');
    assert.equal(sent.custom_include_body, undefined);
    assert.equal(sent.reasoning_effort, undefined);
    const before = structuredClone(sent);
    source = 'claude'; extra = undefined;
    await requestPool(ctx, [], settings, signal(), own);
    assert.deepEqual(sent, before);
});
