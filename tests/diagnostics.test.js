import test from 'node:test';
import assert from 'node:assert/strict';
import { Diagnostics, inspectPrompt, errorCategory } from '../diagnostics.js';
import { install } from '../index.js';
import { parseEvents } from '../engine.js';
import { ConnectionSettings, CONNECTION_KEY } from '../connections.js';

function fixture({ writeFails = false, hooks = true } = {}) {
    const handlers = new Map(), store = {};
    const ctx = { characterId: 0, characters: [{ avatar: 'private-avatar.png' }], chatId: 'private-chat-name', chatMetadata: {},
        chat: [{ is_user: true, mes: 'private user dialogue' }], mainApi: 'openai', extensionSettings: {}, extensionPrompts: store,
        setExtensionPrompt(key, value) { if (writeFails && value) throw new Error('private-key-123'); store[key] = { value }; }, saveMetadata() {},
        eventSource: { on(key, fn) { const list = handlers.get(key) || []; list.push(fn); handlers.set(key, list); },
            emit(key, ...args) { for (const fn of handlers.get(key) || []) fn(...args); },
            removeListener(key, fn) { handlers.set(key, (handlers.get(key) || []).filter(x => x !== fn)); } },
        eventTypes: Object.fromEntries(['GENERATION_STARTED','GENERATION_ENDED','GENERATION_STOPPED','MESSAGE_RECEIVED',
            ...(hooks ? ['GENERATE_AFTER_DATA','CHAT_COMPLETION_SETTINGS_READY'] : [])].map(key => [key, key])) };
    const instance = install({ getContext: () => ctx }, { querySelector: () => null });
    const { director: d, diagnostics: log } = instance;
    d.defer = () => {}; d.log = () => {};
    const s = d.state(); s.enabled = true; s.triggerProbability = 100;
    s.injectionMode = 'user'; s.forceInjection = false;
    s.eventPool = parseEvents(JSON.stringify({ events: [{ title: 'private title', content: 'private event content', weight: 10 }] }), 1, () => 'test-event');
    const emit = (name, ...args) => ctx.eventSource.emit(name, ...args);
    return { ctx, d, s, log, emit, dispose: instance.dispose, intercept: () => globalThis.randomEventDirectorInterceptor([], 1000, () => {}, 'normal') };
}
function prepareRefill(f, apiKey = '') {
    f.ctx.chat.push({ is_user: false, mes: 'private reply', gen_finished: 'done' });
    f.ctx.getPresetManager = () => ({ getCompletionPresetByName: () => ({ prompts: [{ identifier: 'p', role: 'system', content: 'style' }] }) });
    f.s.headerPreset = { nativePresetName: 'test' };
    new ConnectionSettings({ storage: () => f.ctx.extensionSettings }).save({ endpoint: 'https://example.invalid/v1', model: 'mock-model', apiKey, nonStreaming: true });
}
test('诊断：完整注入、组装、发送前检测、消费和清除；导出不包含私密文本', () => {
    const f = fixture();
    try {
        f.emit('GENERATION_STARTED', 'normal', {}, false); f.intercept();
        const prompt = f.ctx.extensionPrompts.random_event_director_one_turn.value;
        f.emit('GENERATE_AFTER_DATA', { prompt: [{ role: 'system', content: prompt }] }, false);
        f.emit('CHAT_COMPLETION_SETTINGS_READY', { messages: [{ role: 'system', content: prompt }], api_key: 'private-key-123' });
        f.ctx.chat.push({ is_user: false, mes: 'private reply', gen_finished: 'done' }); f.emit('MESSAGE_RECEIVED', 1, 'normal'); f.emit('GENERATION_ENDED');
        for (const stage of ['写入扩展提示词','主请求组装检测','Chat Completion 发送前检测','主 AI 回复完成','清除扩展提示词']) {
            assert.ok(f.log.entries.some(row => row.stage === stage && row.status === 'success'), stage);
        }
        const exported = f.log.export();
        for (const secret of ['private-key-123','private-chat-name','private-avatar.png','private event content','private user dialogue','private reply','private title']) assert.ok(!exported.includes(secret), secret);
        assert.equal(f.s.pendingEvent, null); assert.equal(f.ctx.extensionPrompts.random_event_director_one_turn.value, '');
    } finally { f.dispose(); }
});
test('诊断：已写入但组装时丢失，与注入回调没执行分开报告', () => {
    const f = fixture();
    try {
        f.emit('GENERATION_STARTED', 'normal', {}, false); f.intercept();
        f.emit('GENERATE_AFTER_DATA', { prompt: 'main prompt without injection' }, false);
        assert.ok(f.log.entries.some(row => row.stage === '主请求组装检测' && row.status === 'error'));
        f.emit('GENERATION_ENDED'); f.log.clear(false);
        f.emit('GENERATION_STARTED', 'normal', {}, false); f.emit('GENERATE_AFTER_DATA', { prompt: 'main' }, false); f.emit('GENERATION_ENDED');
        assert.ok(f.log.entries.some(row => row.stage === '注入回调' && row.status === 'warn' && row.message.includes('未收到')));
    } finally { f.dispose(); }
});
test('诊断：0% 正常跳过、预览不掷骰、空池与缺少请求事件', () => {
    const f = fixture({ hooks: false });
    try {
        f.emit('GENERATION_STARTED', 'normal', {}, true);
        assert.ok(f.log.entries.some(row => row.stage === '提示词预览通知' && row.status === 'info'));
        assert.equal(f.log.entries.some(row => row.stage === '随机判定'), false);
        assert.equal(f.d.busy, false); assert.equal(f.s.pendingEvent, null);
        f.s.triggerProbability = 0; f.emit('GENERATION_STARTED', 'normal', {}, false); f.intercept();
        assert.ok(f.log.entries.some(row => row.stage === '随机判定' && row.status === 'skip'));
        f.emit('GENERATION_ENDED');
        f.ctx.chat.push({ is_user: true, mes: 'new user turn' }); f.s.triggerProbability = 100; f.s.eventPool = [];
        f.emit('GENERATION_STARTED', 'normal', {}, false); f.intercept();
        assert.ok(f.log.entries.some(row => row.stage === '事件选择' && row.status === 'warn'));
        assert.ok(f.log.entries.some(row => row.stage === '宿主兼容性' && row.status === 'warn'));
    } finally { f.dispose(); }
});
test('诊断：接口抛错不阻塞宿主，格式错误不记录响应原文', async () => {
    const f = fixture({ writeFails: true });
    try {
        f.emit('GENERATION_STARTED', 'normal', {}, false); assert.doesNotThrow(f.intercept);
        assert.ok(f.log.entries.some(row => row.stage === '写入扩展提示词' && row.status === 'error'));
        assert.ok(!f.log.export().includes('private-key-123'));
        f.emit('GENERATION_ENDED'); prepareRefill(f);
        f.d.request = async () => 'private response with private-key-123';
        assert.equal(await f.d.refill(true), false);
        assert.equal(f.s.generationFailure.reason, 'invalid-json');
        assert.ok(f.log.entries.some(row => row.stage === '事件池生成' && row.status === 'error'));
        assert.ok(!f.log.export().includes('private response'));
    } finally { f.dispose(); }
});
test('诊断：请求失败、超时、中止、JSON 无效、空正文与事件重复分别报告', async () => {
    const f = fixture();
    try {
        const apiKey = 'test-private-api-key';
        prepareRefill(f, apiKey);
        const existing = f.s.eventPool[0];
        f.s.pendingEvent = { event: existing };
        const cases = [
            [new Error(`upstream status 429: ${apiKey}`), '副 AI 请求失败（HTTP 429）'],
            [new Error('Got response status 504'), '副 AI 请求超时（HTTP 504）'],
            [new Error('Generation was aborted.'), '副 AI 请求已中止', 'request'],
            [new DOMException('Aborted', 'AbortError'), '副 AI 请求已中止', 'request'],
            [new SyntaxError('malformed HTTP body'), '副 AI 接口响应不是有效的 JSON'],
            ['{"events": [private model response', '副 AI 输出不是有效的 JSON'],
            ['{"other":[]}', '副 AI 返回缺少 events 数组'],
            ['{"result":[]}', '副 AI 返回的事件列表为空', 'empty-events'],
            ['{"events":[]}', '副 AI 返回的事件列表为空'],
            ['', '副 AI 未返回正文'],
            [JSON.stringify({ events: [existing] }), '没有新的有效候选，事件内容重复', 'duplicate-events'],
        ];
        for (const [result, message, reason] of cases) {
            f.log.clear(false);
            f.s.refillStopped = false; f.s.generationFailure = null;
            let requestSignal;
            f.ctx.ChatCompletionService = { async sendRequest(_payload, _extract, signal) {
                requestSignal = signal;
                if (result instanceof Error) throw result;
                return { content: result };
            } };
            assert.equal(await f.d.refill(true), false);
            assert.equal(requestSignal.aborted, false);
            assert.equal(f.s.refillStopped, true);
            if (reason) assert.equal(f.s.generationFailure.reason, reason);
            const failures = f.log.entries.filter(row => row.stage === '事件池生成' && row.status === 'error');
            assert.deepEqual(failures.map(row => row.message), [message]);
            assert.ok(f.s.generationFailure.message.startsWith(message));
            assert.ok(!f.s.generationFailure.message.includes(apiKey));
            for (const privateText of [apiKey, 'private model response', 'malformed HTTP body']) {
                assert.ok(!f.log.export().includes(privateText));
            }
        }
    } finally { f.dispose(); }
});
// A host SSE reader consumes the body but emits no frames for a plain JSON document.
async function streamFixture(run) {
    const original = globalThis.fetch;
    let body, calls = 0;
    globalThis.fetch = async () => {
        calls++;
        const bytes = new TextEncoder().encode(body);
        return new Response(new ReadableStream({ start(c) {
            for (let i = 0; i < bytes.length; i += 137) c.enqueue(bytes.slice(i, i + 137));
            c.close();
        } }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const f = fixture();
    try {
        prepareRefill(f);
        f.ctx.extensionSettings[CONNECTION_KEY].slots[0].config.nonStreaming = false;
        f.ctx.ChatCompletionService = { async sendRequest(payload, extract, signal) {
            const response = await fetch('/api/backends/chat-completions/generate', {
                method: 'POST', body: JSON.stringify(payload), signal });
            const reader = response.body.pipeThrough(new TransformStream({ transform() {} })).getReader();
            return async function* () {
                await reader.read();
                f.afterRead?.();
                if (f.hostError) throw f.hostError;
                if (f.hostText) yield { text: f.hostText };
            };
        } };
        await run(f, async value => {
            const before = calls;
            body = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
            const result = await f.d.refill(true);
            assert.equal(calls, before + 1);
            return result;
        });
    } finally { f.dispose(); globalThis.fetch = original; }
}

test('副 AI 流式收到完整 JSON，跨块中文、长正文、无帧和宿主 SSE 格式异常都只发一次', async () => {
    await streamFixture(async (f, send) => {
        const events = JSON.stringify({ events: Array.from({ length: 10 }, (_, i) =>
            ({ title: '旅馆消息' + i, content: '钥匙交给旅人' + i, weight: 1 })) });
        const packet = { choices: [{ message: { reasoning_content: '内部资料'.repeat(3000),
            content: [{ type: 'text', text: events }] } }] };
        assert.equal(await send(packet), true);
        assert.equal(f.s.eventPool.length, 10);
        assert.equal(f.s.eventPool[0].content, '钥匙交给旅人0');
        assert.ok(f.log.entries.some(row => row.stage === '副 AI 返回' && row.message.includes('未重发请求')
            && row.details.characters === events.length));
        assert.equal(f.log.export().includes('钥匙交给旅人'), false);
        assert.equal(f.log.export().includes('内部资料'), false);
        f.hostError = Object.assign(new Error('Expected SSE'), { name: 'ProtocolParseError', stage: 'sse' });
        f.log.enabled = false;
        assert.equal(await send(packet), true);
        assert.equal(f.s.eventPool.length, 10);
        f.hostError = new Error('连接断开');
        assert.equal(await send(packet), false);
        assert.match(f.s.generationFailure.message, /连接断开/);
        f.hostError = null;
        f.hostText = events;
        assert.equal(await send({ choices: [{ message: { content: '不能覆盖宿主正文' } }] }), true);
    });
});

test('副 AI 流式返回的空正文、推理、工具调用和接口错误均不作为事件正文', async () => {
    await streamFixture(async (f, send) => {
        for (const [packet, reason] of [
            [{ choices: [{ message: { content: '' } }] }, 'empty-response'],
            [{ choices: [{ message: { content: null, reasoning_content: '仅推理' } }] }, 'reasoning-only'],
            [{ choices: [{ message: { tool_calls: [{ function: { arguments: '工具参数' } }] } }] }, 'tool-calls'],
            [{ error: { message: '接口失败', code: 503 } }, 'request'],
        ]) {
            assert.equal(await send(packet), false);
            assert.equal(f.s.generationFailure.reason, reason);
            assert.equal(f.s.refillStopped, true);
        }
        assert.doesNotMatch(f.log.export(), /仅推理|工具参数/);
    });
});

test('副 AI 已收到完整 JSON 后主动停止，取消优先，不恢复旧回复', async () => {
    await streamFixture(async (f, send) => {
        const before = f.s.eventPool, original = before[0];
        f.afterRead = () => f.d.cancelPreparation();
        const events = Array.from({ length: 10 }, (_, i) => ({ title: '不应采用' + i, content: '旧回复' + i }));
        assert.equal(await send({ choices: [{ message: { content: JSON.stringify({ events }) } }] }), false);
        assert.equal(f.s.eventPool[0], original);
        assert.equal(f.s.generationFailure, null);
        assert.equal(f.s.refillStopped, true);
        assert.equal(f.log.entries.some(row => row.stage === '副 AI 返回'), false);
    });
});

test('诊断：主动停止中止副请求，保留事件且不记为接口故障', async () => {
    const f = fixture();
    try {
        prepareRefill(f);
        const pending = f.s.pendingEvent = { event: f.s.eventPool[0] };
        let requestSignal;
        f.ctx.ChatCompletionService = { async sendRequest(_payload, _extract, signal) {
            requestSignal = signal;
            f.d.cancelPreparation();
            signal.throwIfAborted();
        } };
        assert.equal(await f.d.refill(true), false);
        assert.equal(requestSignal.aborted, true);
        assert.equal(f.s.refillStopped, true);
        assert.equal(f.s.pendingEvent, pending);
        assert.equal(f.s.generationFailure, null);
        assert.ok(f.log.entries.some(row => row.stage === '取消准备' && row.status === 'info'));
        assert.equal(f.log.entries.some(row => row.stage === '事件池生成' && row.status === 'error'), false);
    } finally { f.dispose(); }
});
test('诊断：观察器异常不清除注入或改变消费，重复安装移除观察器', () => {
    const f = fixture();
    try {
        f.emit('GENERATION_STARTED', 'normal', {}, false); f.intercept();
        const before = f.ctx.extensionPrompts.random_event_director_one_turn.value;
        f.emit('GENERATE_AFTER_DATA', { get prompt() { throw new Error('unreadable prompt'); } }, false);
        assert.equal(f.ctx.extensionPrompts.random_event_director_one_turn.value, before);
        assert.ok(f.s.pendingEvent); assert.equal(f.d.run.injected, true);
        assert.ok(f.log.entries.some(row => row.stage === '主请求组装检测' && row.status === 'warn'));
    } finally { f.dispose(); }
    const count = f.log.entries.length;
    f.emit('GENERATE_AFTER_DATA', { prompt: 'unused' }, false); assert.equal(f.log.entries.length, count);
});

test('暂停初月和日志时，其他扩展的请求不包装响应，也不初始化聊天状态', async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () => Response.json({choices:[]});
    const f = fixture();
    try {
        f.log.enabled = false;
        delete f.ctx.chatMetadata.random_event_director_v1;
        const response = await fetch('/api/backends/chat-completions/generate',{method:'POST',body:'{"type":"quiet","messages":[]}'});
        assert.equal(Object.hasOwn(response,'json'),false);
        assert.equal(Object.hasOwn(response.body,'getReader'),false);
        await response.json();
        assert.equal(Object.hasOwn(f.ctx.chatMetadata,'random_event_director_v1'),false);
    } finally { f.dispose(); globalThis.fetch = previous; }
});

test('日常日志不接管助手和酒馆事件分发；暂停或卸载会解除深度诊断', () => {
    const old = globalThis.TavernHelper;
    const generate = () => 'ok';
    globalThis.TavernHelper = { generate };
    const f = fixture();
    const emit = f.ctx.eventSource.emit;
    try {
        assert.equal(globalThis.TavernHelper.generate,generate);
        for (let i=0;i<2;i++) {
            f.log.enabled = true;
            f.log.setDeep(true);
            assert.equal(f.ctx.eventSource.emit,emit);
            assert.notEqual(globalThis.TavernHelper.generate,generate);
            assert.equal(globalThis.TavernHelper.generate(),'ok');
            f.emit('GENERATION_STARTED','normal',{},true);
            assert.equal(f.log.entries.filter(r => r.stage === '提示词预览通知').length,i+1);
            if (i===0) f.log.enabled = false;
            else f.dispose();
            assert.equal(globalThis.TavernHelper.generate,generate);
        }
    } finally { f.dispose(); if (old === undefined) delete globalThis.TavernHelper; else globalThis.TavernHelper = old; }
});

test('宿主界面挂载异常不会打断安装、重复绑定或泄漏全局入口', () => {
    const original = globalThis.fetch, f = fixture();
    const doc = { body:{}, querySelector: q => q==='#extensions_settings2' ? {} : null,
        createElement() { throw new Error('mock mount failed'); } };
    let app;
    try {
        for (let i=0;i<2;i++) {
            app = install({getContext:()=>f.ctx},doc);
            assert.ok(app.diagnostics.entries.some(e=>e.stage==='初月窗口'));
        }
        f.emit('GENERATION_STARTED','normal',{},true);
        assert.equal(app.diagnostics.entries.filter(e=>e.stage==='提示词预览通知').length,1);
    } finally { app?.dispose(); f.dispose(); }
    assert.equal(globalThis.fetch,original);
    assert.equal(globalThis.randomEventDirectorInterceptor,undefined);
});

test('插件重建 Request 后，仍能取回副 AI 正文并与主回合隔离', async () => {
    const previous = globalThis.fetch;
    const responseText = JSON.stringify({events:Array.from({length:10},(_,i)=>({title:'正文',content:'消息'+i,weight:1}))});
    const sent = [];
    globalThis.fetch = async (input,init) => {
        sent.push(JSON.parse(init?.body ?? await input.clone().text()));
        return Response.json({choices:[{message:{content:responseText}}]});
    };
    const f=fixture();
    try {
        prepareRefill(f);
        f.ctx.extensionSettings[CONNECTION_KEY].slots[0].config.nonStreaming=false;
        f.s.injectionMode='force'; f.s.forceInjection=true;
        f.emit('GENERATION_STARTED','normal',{},false);
        f.s.pendingEvent={event:{id:'other',title:'主回合',content:'不能进入副请求'}};
        f.ctx.ChatCompletionService={async sendRequest(payload,_extract,signal) {
            const data = structuredClone(payload);
            data.tools = [{type:'function'}];
            data.messages[0].content = data.messages[0].content.replace(/\\([{}])/g,'$1');
            const input = new Request('https://host.invalid/api/backends/chat-completions/generate',
                {method:'POST',signal,body:JSON.stringify(data)});
            assert.notEqual(input.signal,signal);
            const response = await fetch(input);
            return async function* () {
                const reader=response.body.getReader();
                while (!(await reader.read()).done) { /* Host received JSON in stream mode. */ }
            };
        }};
        const output = await f.d.request(f.ctx,[{role:'user',content:'副请求 \\{测试\\}'}],f.s,new AbortController().signal);
        assert.equal(output,responseText);
        assert.equal(sent.length,1);
        assert.equal(sent[0].tools,undefined);
        assert.deepEqual(sent[0].messages,[{role:'user',content:'副请求 {测试}'}]);
        assert.ok(!f.d.run.transportSucceeded && !f.d.run.cycleKey);
    } finally { f.dispose(); globalThis.fetch=previous; }
});
test('强制注入：同时运行的脚本不借用主请求身份，主请求复制后仍可补回事件', async () => {
    const previous = globalThis.fetch, sent=[];
    globalThis.fetch = async (_,init) => { sent.push(JSON.parse(init.body)); return Response.json({choices:[{message:{content:'回复'}}]}); };
    const f=fixture();
    const send = async payload => (await fetch('/api/backends/chat-completions/generate',
        {method:'POST',body:JSON.stringify(payload)})).json();
    try {
        f.s.injectionMode='force'; f.s.forceInjection=true;
        f.emit('GENERATION_STARTED','normal',{},false); f.intercept();
        const injection = f.ctx.extensionPrompts.random_event_director_one_turn.value;
        assert.ok(injection);
        const rows = [{role:'user',content:'主聊天'}];
        f.emit('GENERATE_AFTER_DATA',{prompt:rows},false);
        for (const type of ['quiet','impersonate','normal',undefined]) {
            const other={type,messages:[{role:'user',content:'插件任务'}]};
            f.emit('CHAT_COMPLETION_SETTINGS_READY',other);
            await send(other);
            assert.deepEqual(sent.at(-1).messages,[{role:'user',content:'插件任务'}]);
        }
        assert.ok(!f.d.run.transportSucceeded);
        const actual = {type:undefined,messages:rows.slice()};
        f.emit('CHAT_COMPLETION_SETTINGS_READY',actual);
        assert.ok(actual.messages[0].content.includes(injection));
        await send({type:'quiet',messages:actual.messages});
        assert.equal(sent.at(-1).messages.length,1);
        assert.ok(!f.d.run.transportSucceeded);
        await send({messages:structuredClone(rows)});
        assert.equal(sent.at(-1).messages.filter(m=>m.content.includes(injection)).length,1);
        assert.ok(f.d.run.transportSucceeded);
    } finally { f.dispose(); globalThis.fetch=previous; }
});

test('诊断：文本/多模态检测、部分模板与超长请求，日志有界且按聊天过滤', () => {
    assert.equal(inspectPrompt({ prompt: 'rule\n  event' }, 'rule event', 'event').found, true);
    const partial = inspectPrompt({ messages: [{ content: [{ type: 'image_url', image_url: { url: 'secret-url' } }, { type: 'text', text: 'event' }] }] }, 'rule event', 'event');
    assert.equal(partial.found, false); assert.equal(partial.eventFound, true);
    assert.equal(inspectPrompt({ prompt: 'x'.repeat(2000001) }, 'event', 'event').truncated, true);
    let ctx = { chatId: 'secret-A', characterId: 0, chatMetadata: {}, chat: [] };
    const log = new Diagnostics(() => ctx, { limit: 3 });
    log.record('测试', 'info', '第一条', { apiKey: 'secret-key', model: 'secret-model', count: 1 });
    ctx = { ...ctx, chatId: 'secret-B' }; log.record('测试', 'info', '第二条');
    assert.equal(log.list().length, 1); assert.equal(log.list(false).length, 2);
    log.enabled = false; log.record('测试', 'info', '不得记录'); assert.equal(log.entries.length, 2);
    log.enabled = true; log.record('测试', 'info', '第三条'); log.record('测试', 'info', '第四条'); assert.equal(log.entries.length, 3);
    assert.ok(!log.export(false).includes('secret-')); log.clear(); assert.equal(log.entries.length, 0);
    assert.ok(!errorCategory(new Error('API secret-key')).includes('secret-key'));
});
