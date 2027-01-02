import test from 'node:test';
import assert from 'node:assert/strict';
import { apiBase, ConnectionSettings, CONNECTION_KEY } from '../connections.js';
import { HeaderLibrary, normalizeHeader, headerFromNative, normalizeGeneration, nativeHeaderReference, headerMessages } from '../headers.js';
import { requestPool } from '../api.js';
import { Director, poolPrompt, hiddenPrompt } from '../engine.js';
import { PresetLibrary, DEFAULT_PRESET } from '../presets.js';

const own = { mode: 'independent', endpoint: 'https://example.invalid/v1/chat/completions', apiKey: 'unit-test-only-key', model: 'secondary-model' };
const selected = nativeHeaderReference('旅馆');
const header = () => normalizeHeader({ name: '前置旅馆规则', messages: [{ role: 'system', content: '{{char}} 在旅馆；保留 {{user}} 的自主权。' }], generation: { temperature: 0.35, top_p: 0.8, max_tokens: 3000 } });
const native = () => ({ temperature: 0.4, top_p: 0.85, openai_max_tokens: 4096, custom_include_headers: 'PRIVATE', proxy_password: 'PRIVATE',
    prompts: [{ identifier: 'one', role: 'system', content: '第一段' }, { identifier: 'off', content: '关闭段' },
        { identifier: 'history', marker: true }, { identifier: 'two', role: 'user', content: '第二段' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'two', enabled: true }, { identifier: 'off', enabled: false },
        { identifier: 'history', enabled: true }, { identifier: 'one', enabled: true }] }] });

test('独立 API 地址支持基础地址和完整聊天补全地址，拒绝凭据与非 HTTP 协议', () => {
    assert.equal(apiBase(own.endpoint), 'https://example.invalid/v1');
    assert.equal(apiBase('http://localhost:1234/v1/'), 'http://localhost:1234/v1');
    for (const address of ['not-url', 'file:///tmp/api', 'https://name:pass@example.invalid/v1', 'https://example.invalid/v1?key=x']) assert.throws(() => apiBase(address));
});
test('连接配置全局保存，密钥不进入导演或头部预设导出', () => {
    const storage = {}; let writes = 0;
    const c = new ConnectionSettings({ storage: () => storage, persist: () => writes++ });
    c.save(own); assert.equal(c.read().model, own.model); assert.equal(writes, 1); assert.equal(storage[CONNECTION_KEY].slots[0].config.apiKey, own.apiKey);
    const library = new PresetLibrary({ storage: () => storage, makeId: () => 'director' });
    assert.ok(!library.exportJSON(DEFAULT_PRESET).includes(own.apiKey));
    const heads = new HeaderLibrary({ storage: () => storage, makeId: () => 'header' });
    assert.ok(!heads.exportJSON({ ...header(), apiKey: own.apiKey }).includes(own.apiKey));
    assert.throws(() => c.save({ ...own, apiKey: 'a\nb' }));
});
test('独立副 AI 不依赖主 API 连通，使用自己的 URL、模型和密钥，不继承头部参数', async () => {
    let captured, passed;
    const ctx = { getPresetManager: () => ({ getCompletionPresetByName: () => native() }),
        onlineStatus: 'no_connection', mainApi: 'kobold', chatCompletionSettings: { model: 'MAIN', custom_url: 'MAIN-URL' },
        ChatCompletionService: { sendRequest: async (payload, extract, signal) => { captured = payload; passed = signal; assert.equal(extract, true); return { content: 'EVENTS' }; } } };
    const signal = new AbortController().signal;
    const messages = headerMessages(selected, ctx);
    assert.equal(await requestPool(ctx, messages, { headerPreset: selected }, signal, own), 'EVENTS');
    assert.deepEqual(captured.messages.map(m => m.content), ['第二段', '第一段']);
    assert.equal(captured.custom_url, 'https://example.invalid/v1'); assert.equal(captured.model, own.model);
    assert.equal(JSON.parse(captured.custom_include_headers).Authorization, `Bearer ${own.apiKey}`);
    assert.equal(captured.temperature, 0.8); assert.equal(captured.max_tokens, undefined); assert.equal(passed, signal);
    assert.deepEqual(ctx.chatCompletionSettings, { model: 'MAIN', custom_url: 'MAIN-URL' });
    assert.equal(captured.proxy_password, undefined); assert.equal(captured.secret_id, undefined);
});
test('未配置或旧版共用连接不能借用主 API，确认保存后只使用独立连接', async () => {
    const storage = {}, connection = new ConnectionSettings({ storage: () => storage });
    const sent = [], signal = new AbortController().signal;
    const ctx = { mainApi: 'openai', onlineStatus: 'connected', ChatCompletionService: {
        presetToGeneratePayload: () => assert.fail('不得继承主连接'),
        sendRequest: async payload => { sent.push(payload); return { content: 'OK' }; },
    } };
    const settings = { headerPreset: selected };
    assert.equal(connection.read().mode, 'independent');
    await assert.rejects(requestPool(ctx, [], settings, signal, connection.read()), /地址/);
    storage.random_event_director_connection_v1 = { ...own, mode: 'current' };
    assert.equal(connection.read().needsConfirmation, true);
    await assert.rejects(requestPool(ctx, [], settings, signal, connection.read()), /确认独立 API/);
    assert.throws(() => connection.save({ ...own, endpoint: '' }), /地址/);
    assert.equal(sent.length, 0);
    connection.save(own);
    assert.equal(connection.read().needsConfirmation, false);
    assert.equal(await requestPool(ctx, [], settings, signal, connection.read()), 'OK');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].custom_url, 'https://example.invalid/v1');
    assert.equal(sent[0].model, own.model);
    assert.equal(JSON.parse(sent[0].custom_include_headers).Authorization, `Bearer ${own.apiKey}`);
});
test('无密钥接口明确覆盖 Authorization，不意外复用主聊天密钥', async () => {
    let captured;
    await requestPool({ ChatCompletionService: { sendRequest: async p => { captured = p; return { content: 'ok' }; } } }, [], { headerPreset: selected }, new AbortController().signal, { ...own, apiKey: '' });
    assert.equal(JSON.parse(captured.custom_include_headers).Authorization, '');
});
test('错误配置和已取消请求不发请求；接口错误文本隐藏用户密钥', async () => {
    let requests = 0;
    const ctx = { ChatCompletionService: { sendRequest: async () => { requests++; throw new Error(`invalid key ${own.apiKey}`); } } };
    await assert.rejects(requestPool(ctx, [], { headerPreset: selected }, new AbortController().signal, { ...own, endpoint: '' }), /地址/);
    await assert.rejects(requestPool(ctx, [], { headerPreset: selected }, new AbortController().signal, { ...own, model: '' }), /模型/);
    const stopped = new AbortController(); stopped.abort(); await assert.rejects(requestPool(ctx, [], { headerPreset: selected }, stopped.signal, own));
    assert.equal(requests, 0);
    await assert.rejects(requestPool(ctx, [], { headerPreset: selected }, new AbortController().signal, own), e => !e.message.includes(own.apiKey) && e.message.includes('[已隐藏]'));
});
test('酒馆头部导入按启用顺序保留文本与角色，参数一起导入，剔除连接凭据', () => {
    const source = native(), p = headerFromNative(source, '本地酒馆预设');
    assert.deepEqual(p.messages.map(m => m.content), ['第二段', '第一段']); assert.equal(p.messages[0].role, 'user');
    assert.deepEqual(p.generation, { temperature: 0.4, top_p: 0.85, max_tokens: 4096 });
    assert.ok(!JSON.stringify(p).includes('PRIVATE')); assert.equal(source.prompts.length, 4);
    assert.throws(() => headerFromNative({ prompts: [{ marker: true }] }));
    assert.throws(() => normalizeGeneration({ max_tokens: 1 })); assert.throws(() => normalizeGeneration({ temperature: 3 }));
});
test('自定义头部预设增删和 JSON 往返，导入只新增，同名编号', () => {
    const storage = {}; let id = 0; const lib = new HeaderLibrary({ storage: () => storage, makeId: () => `h-${++id}` });
    const p = lib.save(header()), copy = lib.importJSON(lib.exportJSON(p));
    assert.notEqual(p.id, copy.id); assert.equal(copy.name, `${p.name} (2)`); assert.deepEqual(copy.generation, p.generation);
    const before = JSON.stringify(storage); assert.throws(() => lib.importJSON('{"type":"random-event-director-header","version":2}'));
    assert.equal(JSON.stringify(storage), before); lib.remove(p.id); assert.equal(lib.list().length, 1);
});
function engine() {
    const storage = {}, connection = new ConnectionSettings({ storage: () => storage }); let resolve, prompt = '', id = 0;
    const presets = { 旅馆: header(), 新规则: native() };
    let ctx = { characterId: 0, characters: [{ avatar: 'hotel.png' }], chatId: 'A', chatMetadata: {}, name2: '老板', name1: '玩家',
        extensionSettings: storage, getPresetManager: () => ({ getCompletionPresetByName: name => presets[name] }),
        chat: [{ is_user: true, mes: '旅馆' }, { is_user: false, mes: '老板打开了门。', gen_finished: 'done' }] };
    const d = new Director({ context: () => ctx, connection, inject: p => { prompt = p; }, persist: () => {}, log: () => {}, rng: () => 0,
        makeId: () => `id-${++id}`, defer: () => {}, request: () => new Promise(r => { resolve = r; }) });
    d.applyHeader(selected);
    const s = d.state(); s.eventPoolGenerationTurn = 1;
    s.eventPool = [{ id: 'event', title: '门响', content: '有人敲门', type: 'daily', weight: 10 }];
    return { d, s, get ctx() { return ctx; }, set ctx(v) { ctx = v; }, get prompt() { return prompt; }, finish: () => resolve('{"events":[{"title":"新事件","content":"来信"}]}') };
}
test('头部先于事件生成提示词，名称占位符替换，主 AI 注入不混入头部', () => {
    const f = engine(); const messages = poolPrompt(f.ctx, f.s, 6);
    assert.match(messages[0].content, /老板.*玩家/); assert.match(messages[1].content, /生成 6 个/);
    assert.ok(!hiddenPrompt(f.s.pendingEvent?.event || { content: '门响' }).includes('旅馆；'));
});
test('切换酒馆预设取消旧副请求，保留待用模板且不继承预设采样参数', async () => {
    const f = engine(); f.s.enabled = true; await f.d.rollNow(); const prepared = f.s.pendingEvent.injection;
    const refill = f.d.refill(true);
    await new Promise(resolve => setImmediate(resolve));
    const signal = f.d.fill.controller.signal;
    f.s.enabled = false; f.d.applyHeader(nativeHeaderReference('新规则'));
    assert.equal(signal.aborted, true);
    f.finish();
    assert.equal(await refill, false); assert.equal(f.s.eventPool.length, 0); assert.equal(f.s.pendingEvent.injection, prepared);
    f.s.enabled = true; f.d.start('normal'); f.d.intercept('normal'); assert.equal(f.prompt, prepared);
    assert.throws(() => f.d.applyHeader(selected), /等待主生成/); f.d.end();
    assert.equal(f.s.headerPreset.nativePresetName, '新规则');
    assert.deepEqual(f.s.headerPreset.generation, {});
    assert.equal(headerMessages(f.s.headerPreset, f.ctx)[0].content, '第二段');
    f.ctx = { ...f.ctx, chatId: 'B', chatMetadata: {}, chat: [] }; f.d.switchChat();
    assert.equal(f.d.state().headerPreset, null);
});
test('更换独立连接取消旧请求，密钥不会被保存到聊天 metadata', async () => {
    const f = engine(); f.s.eventPool = []; f.s.enabled = true;
    const refill = f.d.refill();
    await new Promise(resolve => setImmediate(resolve));
    const signal = f.d.fill.controller.signal;
    f.s.enabled = false; f.d.applyConnection(own);
    assert.equal(signal.aborted, true);
    f.finish();
    assert.equal(await refill, false); assert.ok(!JSON.stringify(f.ctx.chatMetadata).includes(own.apiKey));
    f.d.start('normal'); assert.throws(() => f.d.applyConnection(own));
});

test('旧副 AI 作为导演档位读取，保存后保持跟随引用，删除后不复活', () => {
    const legacy = { ...own, nonStreaming: true, excludeSampling: true, isolatedEnvironment: true };
    const storage = { random_event_director_connection_v1: legacy };
    const director = new ConnectionSettings({ storage: () => storage });
    const other = new ConnectionSettings({ storage: () => storage, system: 'other' });
    const id = director.selected();
    assert.ok(id);
    assert.deepEqual(director.read(), { ...legacy, needsConfirmation: false, slotId: id });
    assert.equal(storage[CONNECTION_KEY], undefined);
    other.save(null, { action: 'follow' });
    director.save({ ...legacy, model: 'updated' });
    assert.equal(other.read().model, 'updated');
    assert.equal(other.read().slotId, id);
    assert.equal(director.slots().length, 1);
    assert.throws(() => director.save(null, { action: 'delete' }));
    other.save({ ...own, model: 'separate' }, { id: '' });
    director.save(null, { action: 'delete' });
    assert.equal(director.read().model, '');
    assert.equal(other.read().model, 'separate');
});
