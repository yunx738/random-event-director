import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeHeaderReference, headerMessages, activeHeader, builtinHeaderReference, pinHeader } from '../headers.js';
import { requestPool, completionPresets } from '../api.js';
import { Director, poolPrompt } from '../engine.js';
import { presetCopy, saveAdaptation } from '../preset-adaptation.js';
import { EventArchive } from '../event-archive.js';
import { chatIdentity } from '../chat-identity.js';

const connection = { mode: 'independent', endpoint: 'https://test.invalid/v1', model: 'SECONDARY-MODEL', apiKey: 'LOCAL-TEST-KEY' };

function fixture() {
    const presets = {
        日常: { temperature: .4, top_p_openai: .8, top_k_openai: 40, openai_max_tokens: 4096,
            freq_pen_openai: .2, min_p_openai: .05, custom_url: 'PRESET-URL', proxy_password: 'PRESET-SECRET',
            chat_completion_source: 'OTHER-PROVIDER', openai_model: 'OTHER-MODEL',
            prompts: [{ identifier: 'a', role: 'system', content: '{{char}} 与 {{user}}' },
                { identifier: 'b', role: 'user', content: '第二段' }, { identifier: 'off', content: '关闭' }, { identifier: 'history', marker: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'b', enabled: true }, { identifier: 'off', enabled: false },
                { identifier: 'history', enabled: true }, { identifier: 'a', enabled: true }] }] },
        探索: { temperature: .9, openai_max_tokens: 8192, prompts: [{ role: 'system', content: '探索的方向' }] },
    };
    const ctx = { mainApi: 'openai', onlineStatus: 'connected', name2: '老板', name1: '玩家', characterId: 0,
        characters: [{ avatar: 'hotel.png' }], chatId: 'A', chatMetadata: {}, chat: [], extensionSettings: {},
        getPresetManager: () => ({ getPresetList: () => ({ preset_names: Object.fromEntries(Object.keys(presets).map((name, i) => [name, i])) }),
            getCompletionPresetByName: name => presets[name] }) };
    return { presets, ctx };
}

test('native preset catalog lists all saved presets; references retain no prompt or connection copies', () => {
    const { ctx } = fixture();
    assert.deepEqual(new Set(completionPresets(ctx, 'openai')), new Set(['日常', '探索']));
    const reference = nativeHeaderReference('日常');
    assert.deepEqual(activeHeader(JSON.parse(JSON.stringify(reference))), reference);
    assert.deepEqual(reference.messages, []); assert.deepEqual(reference.generation, {});
    assert.ok(!JSON.stringify(reference).includes('PRESET-SECRET'));
});

test('legacy header references remain readable but cannot replace the required native preset', () => {
    const ctx = { getPresetManager() { throw new Error('native catalog unavailable'); } };
    assert.throws(() => headerMessages(null, ctx), /选择酒馆预设/);
    const reference = builtinHeaderReference();
    assert.deepEqual(activeHeader(JSON.parse(JSON.stringify(reference))), reference);
    assert.throws(() => headerMessages(reference, ctx), /选择酒馆预设/);
    assert.equal(activeHeader({ builtinHeader: 'unknown' }), null);
    assert.deepEqual(activeHeader({ ...reference, messages: [{ role: 'system', content: 'stale copied text' }] }), reference);
});

test('连续改名保留预设副本和排除记录，普通分支不会继承原聊天身份', () => {
    const {ctx, presets} = fixture();
    const header = nativeHeaderReference('日常');
    pinHeader(header,ctx);
    const copy = presetCopy(ctx,'日常');
    saveAdaptation(ctx,'日常',{revision:copy.revision, excluded:[0]});
    const expected = headerMessages(header,ctx);
    assert.equal(expected.length,1);
    delete presets.日常;
    ctx.chatMetadata.test = { owner:chatIdentity(ctx) };
    const archive = new EventArchive({ save() {} },'test');
    archive.enter(ctx);
    for (const [a,b] of [['A','B'],['B','C']]) archive.renamed(ctx,
        {original_file:a+'.jsonl',avatar_url:'hotel.png'},{sanitizedFileName:b});
    ctx.chatId = 'C';
    archive.enter(ctx);
    assert.equal(presetCopy(ctx,'日常'),copy);
    assert.deepEqual(headerMessages(header,ctx),expected);
    for (const chatId of ['A','B','D']) assert.equal(presetCopy({...ctx,chatId},'日常'),null);
});

test('switching native copies releases the unused copy and keeps other chats pinned', () => {
    const f = fixture(); let ctx = f.ctx;
    const d = new Director({ context: () => ctx, inject() {}, persist() {}, defer() {}, makeId: () => 'id' });
    assert.equal(d.state().headerPreset, null);
    assert.throws(() => d.applyHeader(builtinHeaderReference()), /选择酒馆预设/);
    d.applyHeader(nativeHeaderReference('探索'));
    assert.equal(poolPrompt(ctx, d.state(), 1)[0].content, '探索的方向');
    ctx = { ...ctx, chatId: 'B', chatMetadata: {} }; d.switchChat();
    assert.equal(d.state().headerPreset, null);
    d.applyHeader(nativeHeaderReference('探索'));
    const shared = presetCopy(ctx, '探索');
    assert.equal(shared, presetCopy(f.ctx, '探索'));
    f.presets.探索.prompts[0].content = '编辑后的探索';
    d.applyHeader(nativeHeaderReference('日常'));
    assert.equal(presetCopy(ctx, '探索'), null);
    assert.equal(poolPrompt(ctx, d.state(), 1)[0].content, '第二段');
    assert.throws(() => d.applyHeader(null), /选择酒馆预设/);
    assert.equal(d.state().headerPreset.nativePresetName, '日常');
    ctx = f.ctx; d.switchChat();
    assert.equal(d.state().headerPreset.nativePresetName, '探索');
    assert.equal(poolPrompt(ctx, d.state(), 1)[0].content, '探索的方向');
    d.applyHeader(nativeHeaderReference('日常'));
    d.applyHeader(nativeHeaderReference('探索'));
    assert.equal(poolPrompt(ctx, d.state(), 1)[0].content, '编辑后的探索');
    assert.notEqual(presetCopy(ctx, '探索').revision, shared.revision);
    d.dispose();
});

test('a pinned copy works without the native manager and requires a configured secondary connection', async () => {
    const { ctx } = fixture(), sent = [];
    const headerPreset = nativeHeaderReference('探索');
    pinHeader(headerPreset, ctx);
    ctx.getPresetManager = () => { throw new Error('must not reload pinned text'); };
    ctx.ChatCompletionService = {
        presetToGeneratePayload: () => assert.fail('must not call the main API preset converter'),
        sendRequest: async payload => { sent.push(payload); return { content: 'ok' }; },
    };
    const settings = { headerPreset }, messages = headerMessages(headerPreset, ctx);
    assert.deepEqual(messages, [{ role: 'system', content: '探索的方向' }]);
    const signal = new AbortController().signal;
    await assert.rejects(requestPool(ctx, messages, settings, signal), /地址/);
    assert.equal(sent.length, 0);
    assert.equal(await requestPool(ctx, messages, settings, signal, connection), 'ok');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].model, 'SECONDARY-MODEL'); assert.equal(sent[0].custom_url, 'https://test.invalid/v1');
    assert.equal(sent[0].messages, messages); assert.equal(sent[0].temperature, .8); assert.equal(sent[0].max_tokens, undefined);
});
test('an unpinned native header follows the enabled order, roles and host edits', () => {
    const { ctx, presets } = fixture(), reference = nativeHeaderReference('日常');
    assert.deepEqual(headerMessages(reference, ctx), [{ role: 'user', content: '第二段' }, { role: 'system', content: '老板 与 玩家' }]);
    const long = '长文本'.repeat(8000); presets.日常.prompts[0].content = long;
    assert.equal(headerMessages(reference, ctx)[1].content, long);
    delete presets.日常;
    assert.throws(() => headerMessages(reference, ctx), /酒馆预设不存在/);
});
test('native header uses the character order and the host macro processor', () => {
    const { ctx, presets } = fixture();
    presets.日常.prompt_order.unshift({ character_id: 0, order: [{ identifier: 'a', enabled: true }] });
    ctx.substituteParams = value => `酒馆替换:${value}`;
    assert.deepEqual(headerMessages(nativeHeaderReference('日常'), ctx), [{ role: 'system', content: '酒馆替换:{{char}} 与 {{user}}' }]);
});
test('an adapted copy sends only retained preset text and never inherits generation settings', async () => {
    const { ctx, presets } = fixture(), sent = [];
    const headerPreset = nativeHeaderReference('日常');
    pinHeader(headerPreset, ctx);
    const copy = presetCopy(ctx, '日常');
    saveAdaptation(ctx, '日常', { revision: copy.revision, excluded: [0] });
    ctx.ChatCompletionService = {
        presetToGeneratePayload: () => assert.fail('unexpected main API converter'),
        sendRequest: async payload => { sent.push(payload); return { content: 'ok' }; },
    };
    const send = () => requestPool(ctx, headerMessages(headerPreset, ctx), { headerPreset }, new AbortController().signal, connection);
    await send();
    assert.equal(presets.日常.custom_url, 'PRESET-URL');
    assert.equal(presets.日常.prompts[1].content, '第二段');
    presets.日常.openai_max_tokens = 6000;
    presets.日常.prompts[0].content = '新的文本';
    await send();
    assert.equal(sent.length, 2);
    for (const payload of sent) {
        assert.deepEqual(payload.messages, [{ role: 'system', content: '老板 与 玩家' }]);
        assert.equal(payload.chat_completion_source, 'custom');
        assert.equal(payload.custom_url, connection.endpoint);
        assert.equal(payload.model, connection.model);
        assert.equal(payload.temperature, .8);
        for (const key of ['proxy_password', 'openai_model', 'top_p', 'max_tokens']) assert.equal(payload[key], undefined);
        assert.ok(!JSON.stringify(payload).includes('PRESET-SECRET'));
    }
});
test('independent API ignores native sampling aliases and keeps its own connection credentials', async () => {
    const { ctx } = fixture(); let sent;
    ctx.ChatCompletionService = { sendRequest: async payload => { sent = payload; return { content: 'ok' }; } };
    await requestPool(ctx, [], { headerPreset: nativeHeaderReference('日常') }, new AbortController().signal,
        { mode: 'independent', endpoint: 'https://test.invalid/v1', apiKey: 'LOCAL-TEST-KEY', model: 'SECONDARY-MODEL' });
    assert.equal(sent.top_p, undefined); assert.equal(sent.top_k, undefined); assert.equal(sent.max_tokens, undefined);
    assert.equal(sent.frequency_penalty, undefined); assert.equal(sent.min_p, undefined);
    assert.equal(sent.custom_url, 'https://test.invalid/v1'); assert.equal(sent.model, 'SECONDARY-MODEL');
    assert.equal(JSON.parse(sent.custom_include_headers).Authorization, 'Bearer LOCAL-TEST-KEY');
    assert.equal(sent.proxy_password, undefined);
});
test('changing the native reference clears stale candidates, and it affects only the current chat', () => {
    const f = fixture(); let ctx = f.ctx;
    const d = new Director({ context: () => ctx, request: async () => '', inject() {}, persist() {}, defer() {}, makeId: () => 'id' });
    d.applyHeader(nativeHeaderReference('日常'));
    d.state().eventPool = [{ id: 'old', title: '旧事件', content: '旧方向', weight: 10 }];
    d.applyHeader(nativeHeaderReference('探索'));
    assert.equal(d.state().eventPool.length, 0); assert.equal(poolPrompt(ctx, d.state(), 1)[0].content, '探索的方向');
    ctx = { ...ctx, chatId: 'B', chatMetadata: {} }; d.switchChat();
    assert.equal(d.state().headerPreset, null);
    assert.equal(presetCopy(ctx, '探索'), null);
    assert.ok(presetCopy(f.ctx, '探索'));
});
