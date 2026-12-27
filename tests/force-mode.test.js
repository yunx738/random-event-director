import test from 'node:test';
import assert from 'node:assert/strict';
import { Director, config } from '../engine.js';
import { nativeHeaderReference } from '../headers.js';
import { installRequestTrace, observeResponse } from '../request-trace.js';
import { installTavernHelperTrace } from '../tavern-helper-trace.js';
import { install } from '../index.js';

function fixture({ mode = 'force', fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '成功正文' } }] })) } = {}) {
    let n = 0, prompt = '';
    const ctx = { chatId: 'A', characterId: 0, characters: [{ avatar: 'a.png' }], chatMetadata: {},
        chat: [{ is_user: true, mes: '场景' }], extensionSettings: {} };
    const records = [];
    const d = new Director({ context: () => ctx, request: async () => '', inject: value => { prompt = value; },
        persist() {}, changed() {}, defer() {}, rng: () => 0, makeId: () => String(++n), log() {},
        diagnostics: { record: (...args) => records.push(args), begin: () => '1' } });
    const s = d.state(); Object.assign(s, config({ enabled: true, triggerProbability: 100, injectionMode: mode }));
    s.eventPool = [{ id: 'e', title: '风暴', content: '风暴忽然逼近。', weight: 10 }];
    const host = { fetch };
    const trace = installRequestTrace({ host, context: () => ctx, getEvent: () => d.forcedEvent(),
        onTransport: (...args) => d.transport(...args), record: (...args) => records.push(args) });
    const send = (type, signal) => host.fetch('/api/backends/chat-completions/generate', {
        method: 'POST', signal, body: JSON.stringify({ ...(type ? { type } : {}), messages: [{ role: 'user', content: '正文输入' }] }) });
    const start = () => { d.start('normal'); d.intercept('normal'); };
    const reply = () => { ctx.chat.push({ is_user: false, mes: '角色回复', gen_finished: 'done' }); d.receive(ctx.chat.length - 1, 'regenerate'); };
    return { d, s, ctx, host, trace, send, start, reply, records, get prompt() { return prompt; }, dispose() { trace.dispose(); d.dispose(); } };
}

test('旧配置迁移为强制，已迁移配置保留手动选择，隐藏骰子与回合上限可保存', () => {
    assert.equal(config({ forceInjection: true }).injectionMode, 'force');
    assert.equal(config({ injectionMode: 'force' }).forceInjection, true);
    assert.equal(config({ setupVersion: 1, injectionMode: 'system' }).forceInjection, false);
    assert.equal(config({ expiryTurns: 50 }).expiryTurns, 5);
    assert.equal(config({ expiryTurns: 1 }).expiryTurns, 3);
    assert.equal(config({ hideDice: true }).hideDice, true);
});

test('强制：只补当前主回合和已知重试，不碰非本轮或站外请求', async () => {
    const sent = [], f = fixture({ fetch: async (_input, init) => { sent.push(JSON.parse(init.body)); return new Response('{}'); } });
    try {
        await f.d.rollNow();
        await f.send('normal');
        f.start(); const event = f.s.pendingEvent.event;
        for (const type of ['normal', 'quiet', 'regenerate', 'swipe', 'continue', 'impersonate', undefined, 'custom']) await (await f.send(type)).json();
        for (const url of ['https://other.invalid/v1/chat/completions','https://other.invalid/api/backends/chat-completions/generate']) {
            const raw = await f.host.fetch(url,{method:'POST',body:JSON.stringify({type:'normal',messages:[{role:'user',content:'正文输入'}]})});
            assert.equal(Object.hasOwn(raw,'json'),false);
        }
        assert.equal(sent.length,11);
        for (const [i,payload] of sent.entries()) {
            // Hosts with neither final hook may omit the ordinary turn type.
            const active = i === 1 || i === 7;
            assert.equal(payload.messages.filter(m => m.content.includes(event.content)).length, Number(active));
            assert.equal(payload.messages[0].role, active ? 'system' : 'user');
            assert.equal(payload.messages.at(-1).content, '正文输入');
        }
        assert.equal(f.s.pendingEvent.event, event); assert.equal(f.s.recentEvent, null);
    } finally { f.dispose(); }
});

test('强制：通知早于响应头和完整正文时不消费，完成后只消费一次并解除等待', async () => {
    let resolve, entered; const begun = new Promise(r => { entered = r; });
    const f = fixture({ fetch: () => new Promise(r => { resolve = r; entered(); }) });
    try {
        f.start(); const request = f.send('normal'); await begun;
        f.d.start('regenerate'); f.reply(); f.d.end();
        assert.ok(f.s.pendingEvent); assert.equal(f.s.recentEvent, null); assert.ok(f.prompt);
        resolve(new Response(JSON.stringify({ choices: [{ message: { content: '模型回复' } }] })));
        const response = await request; assert.ok(f.s.pendingEvent);
        await response.json(); await Promise.resolve();
        assert.equal(f.s.pendingEvent, null); assert.equal(f.s.recentEvent.id, 'e'); assert.equal(f.d.busy, false);
        f.d.receive(f.ctx.chat.length - 1, 'normal'); assert.equal(f.s.recentEvent.id, 'e');
    } finally { f.dispose(); }
});

test('只读 fetch 不阻断装卸，后来安装的包装器不会被初月卸载覆盖', async () => {
    const fetch = async () => Response.json({});
    const logs = [];
    for (const host of [Object.freeze({fetch}),{fetch}]) {
        const trace = installRequestTrace({context:()=>({}),getEvent:()=>null,host,record:(...row)=>logs.push(row)});
        if (Object.isFrozen(host)) assert.equal(host.fetch,fetch);
        else {
            const inner = host.fetch, outer = (...args)=>inner(...args);
            host.fetch=outer;
            trace.dispose();
            assert.equal(host.fetch,outer);
            assert.deepEqual(await (await host.fetch('/api/backends/chat-completions/generate',{method:'POST'})).json(),{});
        }
        trace.dispose();
    }
    assert.equal(logs.filter(row=>row[0]==='传输层诊断').length,1);
});

test('改名监听识别同源 Request 的副本，只跟进成功的本机改名，不消费宿主响应', async () => {
    const host={location:new URL('https://host.invalid/'), fetch:async input => {
        const body=await input.json();
        return Response.json({ok:body.success,sanitizedFileName:'B'});
    }};
    const seen=[];
    const trace=installRequestTrace({host,context:()=>({}),getEvent:()=>null,record(){},
        onChatRename:(request,result)=>seen.push([request.original_file,result.sanitizedFileName])});
    try {
        for (const [site, success] of [['host',true],['host',false],['other',true]]) {
            const input=new Request('https://'+site+'.invalid/api/chats/rename?x=1',
                {method:'POST',body:JSON.stringify({original_file:'A.jsonl',success})});
            assert.equal((await (await host.fetch(input)).json()).ok,success);
        }
        assert.deepEqual(seen,[['A.jsonl','B']]);
    } finally { trace.dispose(); }
});

test('强制：网络失败保留事件，重试新请求成功后才消费', async () => {
    let attempt = 0; const f = fixture({ fetch: async () => { if (++attempt === 1) throw new Error('网络错误'); return new Response('{"choices":[{"message":{"content":"正文"}}]}'); } });
    try {
        f.start(); await assert.rejects(f.send('normal')); f.reply(); f.d.end();
        assert.ok(f.s.pendingEvent); assert.equal(f.s.recentEvent, null); assert.equal(f.d.busy, false);
        f.start(); await (await f.send('normal')).json();
        assert.equal(f.d.run.transportSucceeded, true, JSON.stringify(f.records));
        f.reply(); f.d.end();
        assert.equal(f.s.pendingEvent, null); assert.equal(f.s.recentEvent.id, 'e');
    } finally { f.dispose(); }
});

test('强制：后台和初月自己的副 AI 均不能确认正文成功', async () => {
    const f = fixture();
    try {
        f.start(); const signal = new AbortController().signal; f.trace.markSecondary(signal);
        await (await f.send('quiet')).json(); await (await f.send(undefined, signal)).json();
        f.reply(); f.d.end(); assert.ok(f.s.pendingEvent); assert.equal(f.s.recentEvent, null);
        assert.ok(f.records.some(row => row[3]?.requestRole === 'secondary' && !row[3]?.eventPresent && !row[3]?.forceInjection));
    } finally { f.dispose(); }
});

test('强制：多个请求均注入，成功正文不会一直等待另一个挂起请求', async () => {
    let release, enter;
    const entered = new Promise(r => { enter = r; }); let count = 0;
    const f = fixture({ fetch: () => ++count === 1 ? new Promise(r => { release = r; enter(); })
        : Promise.resolve(new Response('{"choices":[{"message":{"content":"正文"}}]}')) });
    try {
        f.start(); const lingering = f.send('normal'); await entered;
        f.d.start('regenerate'); f.reply(); f.d.end();
        await (await f.send('regenerate')).json();
        assert.equal(f.s.pendingEvent, null); assert.equal(f.d.busy, false); assert.equal(f.s.recentEvent.id, 'e');
        release(new Response('{}')); await (await lingering).json(); assert.equal(f.s.recentEvent.id, 'e');
    } finally { f.dispose(); }
});

test('强制：停止或切换聊天后旧响应不能消费其他回合', async () => {
    const f = fixture();
    try {
        f.start(); const response = await f.send('normal'); const old = f.s;
        f.ctx.chatId = 'B'; f.ctx.chatMetadata = {}; f.ctx.chat = [{ is_user: true, mes: 'B' }]; f.d.switchChat();
        await response.json(); assert.ok(old.pendingEvent); assert.equal(f.d.state().recentEvent, null);
    } finally { f.dispose(); }
});

test('强制：HTTP 错误、JSON 错误对象和空正文不能消费', async () => {
    for (const [body, status] of [['{"error":"失败"}', 200], ['{}', 200], ['{"choices":[]}', 503]]) {
        const f = fixture({ fetch: async () => new Response(body, { status }) });
        try { f.start(); await (await f.send('normal')).json(); f.reply(); f.d.end(); assert.ok(f.s.pendingEvent); assert.equal(f.s.recentEvent, null); }
        finally { f.dispose(); }
    }
});

test('响应观察：SSE 管道原样传递，完整结束成功，错误和主动取消不成功', async () => {
    const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"正文"}}]}\n\ndata: [DONE]\n\n');
    for (const pipeline of [false, true]) {
        const states = [], response = observeResponse(new Response(bytes), ok => states.push(ok));
        const transform = new TransformStream();
        const stream = pipeline ? (response.body.pipeThrough(transform), transform.readable) : response.body;
        const reader = stream.getReader(); const rows = [];
        while (true) { const row = await reader.read(); if (row.done) break; rows.push(...row.value); }
        assert.deepEqual(new Uint8Array(rows), bytes); assert.deepEqual(states, [true]);
    }
    const states = [], response = observeResponse(new Response(new ReadableStream({ start(c) { c.enqueue(bytes); } })), ok => states.push(ok));
    const reader = response.body.getReader(); await reader.read(); await reader.cancel(); assert.deepEqual(states, [false]);
    const errors = [], bad = observeResponse(new Response(new ReadableStream({ start(c) { c.error(new Error('失败')); } })), ok => errors.push(ok));
    const transform = new TransformStream(); bad.body.pipeThrough(transform);
    await assert.rejects(transform.readable.getReader().read()); await Promise.resolve(); assert.deepEqual(errors, [false]);
});

test('楼层通知：拦截前手动事件与拦截后事件均保留，不被正文插件的删除清空', async () => {
    const f = fixture();
    try {
        await f.d.rollNow(); const pending = f.s.pendingEvent;
        f.d.invalidate('delete', 1); f.d.invalidate('swipe', 1); assert.equal(f.s.pendingEvent, pending);
        f.start(); const injection = f.prompt;
        f.d.invalidate('delete', 1); assert.ok(f.s.pendingEvent); assert.equal(f.prompt, injection);
    } finally { f.dispose(); }
});

test('池生命周期：新正文后整池更新，已有待用事件时只手动更新，失败暂停仍有效', async () => {
    let batch = 0, id = 0;
    const ctx = { chatId: 'A', chatMetadata: {}, extensionSettings: {}, chat: [{ is_user: true, mes: '场景' },
        { is_user: false, mes: '天色刚暗下来。', gen_finished: 'done' }], characterId: 0 };
    const d = new Director({ context: () => ctx, inject() {}, persist() {}, changed() {}, defer() {}, log() {}, makeId: () => String(++id), rng: max => max - 1,
        request: async () => JSON.stringify({ events: Array.from({ length: 6 }, (_, i) => ({ title: '标题', content: `${++batch}-${i}` })) }) });
    ctx.getPresetManager = () => ({ getCompletionPresetByName: () => ({ prompts: [{ identifier: 'p', content: 'style', role: 'system' }] }) });
    const s = d.state(); s.enabled = true; s.headerPreset = nativeHeaderReference('demo');
    s.triggerProbability = 100; s.targetCount = 6;
    try {
        assert.equal(await d.refill(), true); assert.equal(s.eventPoolGenerationTurn, 1);
        const first = s.eventPool[0];
        assert.equal(await d.refill(), false); assert.equal(s.eventPool[0], first);
        ctx.chat.push({ is_user: false, mes: '远处传来脚步声。', gen_finished: 'done' });
        s.refillStopped = true;
        assert.equal(await d.refill(), false); assert.equal(s.eventPool[0], first);
        s.refillStopped = false;
        assert.equal(await d.refill(), true); assert.equal(s.eventPoolGenerationTurn, 2);
        assert.equal(s.eventPool.length, 6); assert.ok(!s.eventPool.includes(first));
        assert.equal(await d.rollNow(), true); const pending = s.pendingEvent, original = s.eventPool[0];
        assert.ok(pending);
        for (let i = 0; i < 5; i++) ctx.chat.push({ is_user: false, mes: '一轮', gen_finished: 'done' });
        assert.equal(await d.refill(), false); assert.equal(s.eventPool[0], original);
        assert.equal(await d.refill(true), true); assert.equal(s.eventPoolGenerationTurn, 7);
        assert.equal(s.eventPool.length, 6); assert.ok(!s.eventPool.includes(original)); assert.equal(s.pendingEvent, pending);
        s.refillStopped = true; ctx.chat.push(...Array.from({ length: 10 }, () => ({ mes: '一轮', gen_finished: 'done' })));
        assert.equal(await d.refill(), false); assert.equal(s.pendingEvent, pending);
    } finally { d.dispose(); }
});

function helperFixture(helper) {
    let now = 0, poll;
    const entries = [], ctx = { eventTypes: {}, chatMetadata: {} };
    const host = { TavernHelper: helper, setInterval(fn) { poll = fn; } };
    const trace = installTavernHelperTrace({ host, context: () => ctx, now: () => now,
        record(stage, status, message, details) { entries.push({ stage, status, message, details }); } });
    return { host, entries, dispose: trace.dispose, tick(ms) { now += ms; poll(); },
        queries: () => entries.filter(row => row.stage === '酒馆助手脚本查询') };
}

test('诊断：未安装酒馆助手仅提示一次，不列为异常', () => {
    const f = helperFixture();
    try {
        f.tick(10000); f.tick(10000);
        assert.equal(f.queries().length, 1);
        const [row] = f.queries();
        assert.equal(row.status, 'info');
        assert.match(row.message, /可选/); assert.match(row.message, /自动接入/); assert.match(row.message, /不影响生成/);
        assert.deepEqual(row.details, { helperAvailable: false, scriptListAvailable: false, scriptCount: 0 });
    } finally { f.dispose(); }
});

test('诊断：助手晚加载时自动查询三个范围并接入调用追踪', () => {
    const f = helperFixture(), scopes = [];
    const generate = () => 'same';
    try {
        f.host.TavernHelper = { generate, getScriptTrees({ type }) {
            scopes.push(type);
            return type === 'character' ? [{ type: 'script', id: 'a', name: '测试脚本', enabled: true }] : [];
        } };
        f.tick(2000);
        assert.deepEqual(scopes, ['global', 'preset', 'character']);
        assert.deepEqual(f.queries().map(row => row.status), ['info', 'info']);
        assert.deepEqual(f.queries()[1].details, { helperAvailable: true, scriptListAvailable: true, scriptCount: 1 });
        assert.equal(f.host.TavernHelper.generate(), 'same');
        assert.ok(f.entries.some(row => row.stage === '酒馆助手脚本调用' && row.details.helperMethod === 'generate'));
    } finally { f.dispose(); }
    assert.equal(f.host.TavernHelper.generate, generate);
});

test('诊断：助手脚本查询全部或部分失败均不误报完整可用，恢复后更新状态', () => {
    const failed = new Set(['global', 'preset', 'character']);
    const f = helperFixture({ getScriptTrees({ type }) {
        if (failed.has(type)) throw new Error('private script error');
        return type === 'global' ? [{ type: 'script', id: 'a', name: '测试脚本', enabled: true }] : [];
    } });
    try {
        const [allFailed] = f.queries();
        assert.equal(allFailed.status, 'warn'); assert.match(allFailed.message, /查询失败/);
        assert.deepEqual(allFailed.details, { helperAvailable: true, scriptListAvailable: false, scriptCount: 0 });
        f.tick(10000); assert.equal(f.queries().length, 1);
        failed.delete('global'); f.tick(10000);
        const partial = f.queries().at(-1);
        assert.equal(partial.status, 'warn'); assert.match(partial.message, /部分/);
        assert.deepEqual(partial.details, { helperAvailable: true, scriptListAvailable: false, scriptCount: 1 });
        failed.clear(); f.tick(10000);
        assert.equal(f.queries().length, 3);
        const restored = f.queries().at(-1);
        assert.equal(restored.status, 'info'); assert.equal(restored.details.scriptListAvailable, true);
        assert.ok(!JSON.stringify(f.entries).includes('private script error'));
    } finally { f.dispose(); }
});

test('诊断：无关助手事件不刷日志，生成接口保留调用链', () => {
    const entries = [], helper = { eventEmit() { return 'same'; }, generate() { return Promise.resolve('same'); } };
    const host = { TavernHelper: helper }, trace = installTavernHelperTrace({ host, context: () => ({ eventTypes: {} }), record: (...args) => entries.push(args) });
    try { const before = entries.length; assert.equal(helper.eventEmit('mvu_variable_update'), 'same'); assert.equal(entries.length, before); helper.generate(); assert.ok(entries.some(row => row[0] === '酒馆助手脚本调用')); }
    finally { trace.dispose(); }
});

test('正式入口接线：未调用拦截器时传输层仍绑定事件，副请求不消费，正文成功才消费', async () => {
    const original = globalThis.fetch, sent = [], handlers = new Map();
    globalThis.fetch = async (_input, init) => { sent.push(JSON.parse(init.body)); return new Response('{"choices":[{"message":{"content":"正文"}}]}'); };
    const eventSource = { on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
        removeListener(name, fn) { handlers.set(name, (handlers.get(name) || []).filter(value => value !== fn)); },
        emit(name, ...args) { for (const fn of handlers.get(name) || []) fn(...args); } };
    const ctx = { chatId: 'A', characterId: 0, characters: [{ avatar: 'a.png' }], chatMetadata: {}, chat: [{ is_user: true, mes: '场景' }],
        extensionSettings: {}, extensionPrompts: {}, eventSource,
        eventTypes: Object.fromEntries(['GENERATION_STARTED', 'MESSAGE_RECEIVED', 'GENERATION_ENDED'].map(name => [name, name])),
        setExtensionPrompt(key, value) { this.extensionPrompts[key] = { value }; }, saveSettingsDebounced() {}, saveMetadata() {}, mainApi: 'openai',
        ChatCompletionService: { presetToGeneratePayload: async (_preset, _options, payload) => payload,
            async sendRequest(payload, _extract, signal) { await (await globalThis.fetch('/api/backends/chat-completions/generate', { method: 'POST', signal, body: JSON.stringify(payload) })).json(); return { content: '副 AI 模拟结果' }; } } };
    const doc = { querySelector() { return null; }, addEventListener() {}, removeEventListener() {} };
    let instance;
    try {
        instance = install({ getContext: () => ctx }, doc); const d = instance.director; d.connection.save({ endpoint: 'https://test.invalid/v1', model: 'test', apiKey: 'test' }); d.rng = () => 0; d.defer = () => {};
        const s = d.state(); Object.assign(s, config({ enabled: true, triggerProbability: 100, injectionMode: 'force' }));
        s.headerPreset = nativeHeaderReference('demo');
        s.eventPool = [{ id: 'e', title: '风暴', content: '风暴逼近', weight: 10 }];
        eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
        await d.request(ctx, [{ role: 'user', content: '副请求' }], s, new AbortController().signal);
        assert.ok(!d.run.cycleKey); assert.ok(!d.run.transportSucceeded); assert.ok(!s.pendingEvent);
        const response = await globalThis.fetch('/api/backends/chat-completions/generate', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: '正文输入' }] }) });
        await response.json(); ctx.chat.push({ mes: '正文', gen_finished: 'done' });
        eventSource.emit('MESSAGE_RECEIVED', 1, 'normal'); eventSource.emit('GENERATION_ENDED');
        assert.equal(s.pendingEvent, null); assert.equal(s.recentEvent.id, 'e');
        assert.equal(sent.length, 2); assert.deepEqual(sent.map(p => p.messages.some(m => m.content.includes('风暴逼近'))), [false,true]);
        assert.ok(instance.diagnostics.entries.some(row => row.details.requestRole === 'secondary'));
    } finally { instance?.dispose(); globalThis.fetch = original; }
});
