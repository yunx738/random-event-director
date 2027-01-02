import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeHeaderReference } from '../headers.js';
import { Director, KEY, DEFAULTS, DEFAULT_SETTINGS_KEY, randomInt, choose, parseEvents, poolPrompt, hiddenPrompt, uuid } from '../engine.js';
import { requestPool } from '../api.js';
import { install } from '../index.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const headerPreset = nativeHeaderReference('旅馆预设');
const response = (n = 6, prefix = '') => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({
    id: `ai_${i}`, title: `${prefix}事件${i}`, content: `${prefix}门外出现情境${i}。`, type: 'daily', weight: i + 1 })) });
function fixture(options = {}) {
    let ids = 0, requests = 0, saves = 0, randomCalls = 0, prompt = '', time = 100000;
    const logs = [], queue = [];
    let ctx = { characterId: 0, characters: [{ avatar: 'a.png', description: '旅馆世界', personality: '稳重' }],
        chatId: 'A', chatMetadata: {},
        extensionSettings: { [DEFAULT_SETTINGS_KEY]: { setupVersion: 1, headerPreset,
            injectionMode: 'system', targetCount: 6, triggerProbability: 100 } },
        getPresetManager: () => ({ getCompletionPresetByName: () => ({
            prompts: [{ identifier: 'style', role: 'system', content: '旅馆叙事风格' }] }) }),
        chat: [{ mes: '开场白' }, { mes: '店主在柜台后招手。', gen_finished: 'done' },
            { is_user: true, name: '玩家', mes: '我坐在旅馆里。' }] };
    const d = new Director({ context: () => ctx, request: async (...args) => { requests++; return options.request ? options.request(...args) : response(); },
        inject: p => { prompt = p; }, persist: () => { saves++; }, log: (...args) => logs.push(args),
        rng: max => { randomCalls++; return options.rng ? options.rng(max) : 0; }, makeId: () => `local_${++ids}`,
        now: () => time, defer: fn => queue.push(fn) });
    const state = d.state(); state.enabled = true; state.triggerProbability = 100;
    return { d, state, logs, queue, get ctx() { return ctx; }, set ctx(value) { ctx = value; },
        get requests() { return requests; }, get saves() { return saves; }, get randomCalls() { return randomCalls; }, get prompt() { return prompt; },
        time: delta => { time += delta; }, flush: async () => { for (const fn of queue.splice(0)) fn(); await tick(); } };
}
function reply(f, text = '门外忽然响起三声敲门声。', type = 'normal') {
    const m = { is_user: false, mes: text, gen_finished: new Date().toISOString() };
    f.ctx.chat.push(m); f.d.receive(f.ctx.chat.length - 1, type); return m;
}
async function prepare(f) { assert.equal(await f.d.refill(), true); }

test('聊天写入区分元数据、楼层和宿主保存，切走后拒绝旧聊天写入', () => {
    const f = fixture(), { ctx, d, state } = f;
    const calls = [];
    d.archive = { current() {}, save(target, record, restore) {
        assert.equal(target, ctx);
        assert.equal(record, state);
        calls.push(restore ? 'restore' : 'archive');
    } };
    d.persist = target => { assert.equal(target, ctx); calls.push('metadata'); };
    ctx.saveChat = () => calls.push('chat');
    d.changed = () => calls.push('refresh');
    d.save(ctx, state);
    d.save(ctx, state, { messages: true, restore: true });
    d.save(ctx, state, { hostSaving: true });
    assert.deepEqual(calls, ['archive', 'metadata', 'refresh', 'restore', 'chat', 'refresh', 'archive', 'refresh']);
    calls.length = 0;
    f.ctx = { ...ctx, chatMetadata: {} };
    d.save(ctx, state, { messages: true });
    f.ctx = { ...ctx, chatId: 'B' };
    d.save(ctx, state);
    assert.deepEqual(calls, []);
});

test('旧存档初始化仅移除初月标识，消息和各版本的其他字段保留并保存', () => {
    const f = fixture(), { ctx, d } = f;
    const row = () => ({ extra: { [KEY]: { cycleKey: 'old' }, other: { score: 7 } } });
    Object.assign(ctx.chat[1], row(), { swipe_id: 1, swipe_info: [row(), row()] });
    ctx.chatMetadata[KEY] = { version: 1 };
    let writes = 0;
    ctx.saveChat = () => writes++;
    d.state();
    d.state();
    assert.equal(writes, 1);
    for (const message of [ctx.chat[1], ...ctx.chat[1].swipe_info])
        assert.deepEqual(message.extra, { other: { score: 7 } });
});

test('预览结果供当前任务使用，仅缓存成功聊天的归属', async () => {
    const { ctx, d, state } = fixture();
    d.readMainPrompt = async () => '仅供本轮组装的预览内容';
    assert.equal(await d.previewMainPrompt(ctx, state, new AbortController().signal), '仅供本轮组装的预览内容');
    assert.equal(d.mainPromptSnapshots.get(ctx.chatMetadata), state.owner);
    assert.equal(d.mainPromptSnapshot(), true);
    assert.equal(d.mainPromptSnapshot({ ...ctx, chatId: 'B' }), '');
});

test('十面骰首次点击：开启关闭的聊天并等待唯一补池请求，抽取一次且成功回复后清空', async () => {
    let finish;
    const f = fixture({ request: () => new Promise(resolve => { finish = resolve; }) });
    f.state.enabled = false;
    const initialLength = f.ctx.chat.length;
    const task = f.d.rollNow({ enable: true });
    await tick();
    assert.equal(f.state.enabled, true);
    assert.equal(f.requests, 1);
    assert.equal(f.state.pendingEvent, null);
    finish(response());
    assert.equal(await task, true);
    const event = f.state.pendingEvent.event;
    assert.equal(f.state.eventPool.length, 5);
    assert.equal(await f.d.rollNow({ enable: true }), true);
    assert.equal(f.requests, 1);
    assert.equal(f.state.pendingEvent.event.id, event.id);
    assert.equal(f.ctx.chat.length, initialLength);
    assert.equal(f.prompt, '');
    f.d.start('normal'); f.d.intercept('normal');
    assert.ok(f.prompt.includes(event.content));
    reply(f); f.d.end();
    assert.equal(f.state.pendingEvent, null);
    assert.equal(f.prompt, '');
    assert.equal(f.state.recentEvent.id, event.id);
});

test('十面骰在主生成进行中不自动开启导演或补池', async () => {
    const f = fixture(); f.state.enabled = false; f.d.busy = true;
    assert.equal(await f.d.rollNow({ enable: true }), false);
    assert.equal(f.state.enabled, false); assert.equal(f.requests, 0);
});

test('默认值与副 AI 结构化输出：6 个事件，去重、本地 ID、非法 JSON 拒绝', () => {
    assert.equal(DEFAULTS.triggerProbability, 25); assert.equal(DEFAULTS.targetCount, 10); assert.equal(DEFAULTS.expiryTurns, 5);
    const events = parseEvents('```json\n' + response() + '\n```', 6);
    assert.equal(events.length, 6); assert.equal(new Set(events.map(e => e.id)).size, 6);
    assert.ok(events.every(e => !e.id.startsWith('ai_') && e.status === 'available'));
    assert.throws(() => parseEvents('not JSON', 6));
    assert.throws(() => parseEvents('{"events":[{"title":"","content":""}]}', 6));
    const duplicates = '{"events":[{"title":"a","content":"b"},{"title":"c","content":"b"}]}';
    assert.equal(parseEvents(duplicates, 6).length, 1);
    assert.throws(() => parseEvents('{"events":[{"title":"a","content":"b"},{"title":"c"', 6), /至少需 4 个/);
    assert.throws(() => parseEvents(duplicates, 6, undefined, undefined, { strictPool: true }));
    assert.equal(parseEvents(duplicates, 1).length, 1);
});
test('crypto 拒绝采样与加权选择边界；无 crypto 时不偷偷退化', () => {
    const values = [4294967295, 7];
    assert.equal(randomInt(10, { getRandomValues: a => { a[0] = values.shift(); } }), 7);
    assert.throws(() => randomInt(10, {}));
    const events = [{ title: 'a', weight: 1 }, { title: 'b', weight: 3 }];
    assert.equal(choose(events, () => 0).title, 'a'); assert.equal(choose(events, () => 1).title, 'b');
    assert.equal(choose(events, () => 3).title, 'b'); assert.equal(choose([]), null);
});
test('局域网 HTTP 缺少 randomUUID 时仍使用 crypto 生成稳定本地 ID', () => {
    assert.match(uuid({ getRandomValues: a => a.fill(1) }), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
test('副 AI 读取受限近期剧情、角色背景及补充设定；不请求选择事件', () => {
    const f = fixture(); f.ctx.chat = Array.from({ length: 40 }, (_, i) => ({ mes: `剧情${i}`, is_user: i % 2 === 0 }));
    f.state.worldNotes = '不可出现手机';
    for (const [storyMode, count] of [[false, 6], [true, 16]]) {
        f.state.storyMode = storyMode;
        const messages = poolPrompt(f.ctx, f.state, 6), data = JSON.parse(messages.at(-1).content);
        assert.equal(data.recent_story.length, count);
        assert.equal(data.recent_story[0].text, '剧情' + (40 - count));
        assert.equal(data.recent_story.at(-1).text, '剧情39');
        assert.match(data.background, /不可出现手机/);
        assert.ok(messages.some(m => /不随机选事件/.test(m.content)));
    }
});
test('事件池跳过 0 楼和未完成回复，切换重投版本后只读取新正文', async () => {
    const prompts = [];
    const f = fixture({ request: async (_ctx, messages) => {
        prompts.push(messages.map(m => m.content).join('\n'));
        return response();
    } });
    f.state.triggerProbability = 0;
    f.ctx.chat = [{ mes: '零楼开场白', gen_finished: 'done' }, { is_user: true, mes: '玩家第一楼' }];
    assert.equal(await f.d.refill(true), false);
    const reply = { mes: '仍在生成中', gen_finished: false };
    f.ctx.chat.push(reply);
    assert.equal(await f.d.refill(true), false);
    assert.equal(f.requests, 0);
    Object.assign(reply, { mes: '店主从柜台拿出房间的钥匙。', gen_finished: 'done' });
    assert.equal(await f.d.refill(true), true);
    assert.ok(prompts[0].includes(reply.mes));
    assert.doesNotMatch(prompts[0], /零楼开场白|仍在生成中/);
    Object.assign(reply, { mes: '店主带着来客走向楼梯。', swipe_id: 1, gen_finished: 'done2' });
    f.d.invalidate('swipe', 2);
    await tick();
    assert.equal(await f.d.refill(true), true);
    assert.equal(f.requests, 2);
    assert.ok(prompts[1].includes(reply.mes));
    assert.doesNotMatch(prompts[1], /房间的钥匙|零楼开场白/);
    f.d.dispose();
});
test('完整链路：触发判定和抽取各一次，隐藏注入、成功消费后准备下一池', async () => {
    const f = fixture(); await prepare(f);
    const initialLength = f.ctx.chat.length, oldText = f.ctx.chat.at(-1).mes;
    assert.equal(f.requests, 1);
    assert.equal(f.randomCalls, 1);
    f.d.start('normal'); f.d.intercept('normal');
    assert.equal(f.state.eventPool.length, 5); assert.equal(f.state.pendingEvent.event.status, 'pending');
    assert.equal(f.randomCalls, 2); assert.match(f.prompt, /private scene direction/);
    assert.equal(f.ctx.chat.length, initialLength); assert.equal(f.ctx.chat.at(-1).mes, oldText);
    reply(f); f.d.end(); await f.flush();
    assert.equal(f.state.pendingEvent, null); assert.equal(f.state.recentEvent.status, 'consumed');
    assert.equal(f.requests, 2); assert.equal(f.prompt, ''); assert.ok(f.saves > 0);
    assert.equal(f.state.eventPoolGenerationTurn, 2);
});
test('关闭后不调用副 AI、不随机、不注入；手动按钮也无效', async () => {
    const f = fixture(); f.d.update({ enabled: false });
    f.d.start('normal'); f.d.intercept('normal'); reply(f); f.d.end(); await f.flush();
    assert.equal(await f.d.rollNow(), false); assert.equal(await f.d.refill(true), false);
    assert.equal(f.requests, 0); assert.equal(f.randomCalls, 0); assert.equal(f.prompt, '');
});
test('0% 判定与未触发结果在 regenerate 中保持不变', async () => {
    const f = fixture(); await prepare(f); f.state.triggerProbability = 0;
    f.d.start('normal'); f.d.intercept('normal'); reply(f); f.d.end();
    assert.equal(f.prompt, ''); assert.equal(f.state.recentEvent, null);
    f.state.triggerProbability = 100; const calls = f.randomCalls;
    f.d.start('regenerate'); f.ctx.chat.pop(); f.d.intercept('regenerate');
    assert.equal(f.prompt, ''); assert.equal(f.randomCalls, calls); assert.equal(f.state.eventPool.length, 0);
    assert.equal(f.requests, 1);
});
test('成功后 regenerate / swipe / continue 都复用原事件且只消费一次', async () => {
    const f = fixture(); await prepare(f); f.d.start('normal'); f.d.intercept('normal'); const original = f.prompt;
    reply(f); f.d.end(); const calls = f.randomCalls, consumed = f.state.recentEvent.id;
    for (const type of ['regenerate', 'swipe', 'continue']) {
        f.d.start(type);
        if (type === 'regenerate') { f.ctx.chat.pop(); f.d.invalidate('delete', f.ctx.chat.length); }
        f.d.intercept(type); assert.equal(f.prompt, original);
        reply(f, '门外敲门声再次传来。', type); f.d.end();
    }
    assert.equal(f.randomCalls, calls); assert.equal(f.state.eventPool.length, 0);
    assert.equal(f.state.recentEvent.id, consumed); assert.equal(f.requests, 1);
});
test('中止和失败（含流式部分文本）不消费，重试仍用 pending', async () => {
    for (const failure of ['stop', 'stream-error', 'aborted-stream', 'empty']) {
        const f = fixture(); await prepare(f); f.d.start('normal'); f.d.intercept('normal'); const original = f.prompt;
        if (failure === 'stop') f.d.stop();
        if (failure === 'stream-error') f.ctx.streamingProcessor = { isStopped: true };
        if (failure === 'aborted-stream') f.ctx.streamingProcessor = { abortController: { signal: { aborted: true } } };
        reply(f, failure === 'empty' ? '' : '部分文本'); f.d.end();
        assert.equal(f.state.pendingEvent.event.status, 'pending'); assert.equal(f.state.recentEvent, null);
        f.ctx.streamingProcessor = null; f.d.start('regenerate'); f.ctx.chat.pop(); f.d.intercept('regenerate');
        assert.equal(f.prompt, original); reply(f, '门外忽然响起三声敲门声。', 'regenerate'); assert.equal(f.state.pendingEvent, null);
    }
});
test('GENERATION_ENDED 不当作成功；副 AI/冒充生成/dry run 不掷骰', async () => {
    const f = fixture(); await prepare(f);
    const calls = f.randomCalls;
    for (const type of ['quiet', 'impersonate', 'first_message']) { f.d.start(type); f.d.intercept(type); f.d.end(); }
    f.d.start('normal', {}, true); assert.equal(f.randomCalls, calls);
    f.d.start('normal'); f.d.intercept('normal'); f.d.end();
    assert.ok(f.state.pendingEvent); assert.equal(f.state.recentEvent, null);
});
test('空池正常生成不等待副 AI，即使副 AI 无限挂起', async () => {
    const f = fixture({ request: (_ctx, _msgs, _s, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) });
    const fill = f.d.refill(); await tick();
    const signal = f.d.fill.controller.signal;
    assert.equal(signal.aborted, false);
    f.d.start('normal');
    assert.equal(f.d.intercept('normal'), undefined); assert.equal(f.prompt, '');
    reply(f); f.d.end();
    assert.equal(await fill, false); assert.equal(signal.aborted, true);
    assert.equal(f.state.generationFailure, null); assert.equal(f.state.refillStopped, false);
    f.d.dispose();
});
test('JSON 错误安全跳过、记录错误、自动补池不会每轮重试', async () => {
    const f = fixture({ request: async () => '错误输出' });
    assert.equal(await f.d.refill(), false); assert.ok(f.state.error); assert.equal(f.requests, 1);
    f.d.start('normal'); f.d.intercept('normal'); reply(f); f.d.end(); await f.flush();
    assert.equal(f.requests, 1); assert.equal(f.prompt, '');
});
test('副 AI 请求失败安全返回', async () => {
    const f = fixture({ request: async () => { throw new Error('provider unavailable'); } });
    assert.equal(await f.d.refill(), false); assert.match(f.state.error, /provider unavailable/);
});

test('事件生成失败后停止自动请求，经过冷却和多轮聊天仍须手动重试', async () => {
    let failing = true;
    const f = fixture({ request: async () => { if (failing) throw new Error('provider unavailable'); return response(); } });
    assert.equal(await f.d.refill(), false);
    assert.equal(f.state.generationFailure.target, 'pool');
    assert.match(f.state.generationFailure.message, /provider unavailable/);
    failing = false; f.time(120000);
    for (let i = 0; i < 4; i++) {
        f.ctx.chat.push({ is_user: true, mes: `继续 ${i}` });
        f.d.start(); f.d.intercept(); reply(f); f.d.end(); await f.flush();
    }
    f.d.update({ triggerProbability: 50 }); await f.flush();
    assert.equal(f.requests, 1);
    assert.equal(f.state.refillStopped, true);
    assert.equal(await f.d.refill(), false);
    assert.equal(await f.d.rollNow(), false); // Rolling does not bypass the paused pool.
    assert.equal(await f.d.retryGeneration(), true);
    assert.equal(f.requests, 2); assert.equal(f.state.refillStopped, false);
    assert.equal(f.state.eventPool.length, 6); assert.equal(f.state.pendingEvent, null);
    f.d.dispose();
});

test('失败暂停随聊天保存，切换其他聊天不受影响，手动失败仍保持暂停', async () => {
    const f = fixture({ request: async () => 'invalid JSON' });
    assert.equal(await f.d.refill(), false); assert.equal(f.state.refillStopped, true);
    const original = f.ctx;
    original.chatMetadata = JSON.parse(JSON.stringify(original.chatMetadata));
    f.d.switchChat(); f.time(120000);
    assert.equal(await f.d.refill(), false); assert.equal(f.requests, 1);
    assert.equal(await f.d.refill(true), false); assert.equal(f.requests, 2); assert.equal(f.d.state().refillStopped, true);
    f.ctx = { ...original, chatId: 'B', chatMetadata: {} }; f.d.switchChat();
    assert.equal(f.d.state().refillStopped, false);
    f.d.state().enabled = true; assert.equal(await f.d.refill(), false); assert.equal(f.requests, 3);
    f.ctx = original; f.d.switchChat(); assert.equal(await f.d.refill(), false); assert.equal(f.requests, 3);
    f.d.dispose();
});
test('副 AI 超时会中止请求、清理占用并暂停补池', async () => {
    const f = fixture({ request: async () => new Promise(() => {}) }); f.state.timeoutSeconds = 5; f.state.unlimitedGenerationTime = false;
    const pending = f.d.refill(); await tick();
    const signal = f.d.fill.controller.signal;
    assert.equal(await pending, false); assert.equal(signal.aborted, true); assert.match(f.state.error, /超时/); assert.equal(f.d.fill, null);
    assert.equal(f.state.refillStopped, true); assert.match(f.state.generationFailure.message, /超时/);
});

test('失败小窗手动重试重新生成，即使已有旧池；成功后抽取并清除失败状态', async () => {
    let failing = true;
    const f = fixture({ request: async () => { if (failing) throw new Error('服务暂不可用'); return response(6, '重试'); } });
    f.state.eventPool = [{ id: 'old', title: '旧事件', content: '旧池内容', weight: 10 }];
    assert.equal(await f.d.refill(true, { draw: true }), false);
    assert.equal(f.state.generationFailure.draw, true);
    assert.equal(f.state.eventPool[0].id, 'old');
    failing = false;
    assert.equal(await f.d.retryGeneration(), true);
    assert.equal(f.requests, 2); assert.equal(f.state.refillStopped, false); assert.equal(f.state.generationFailure, null);
    assert.match(f.state.pendingEvent.event.title, /重试/); f.d.dispose();
});
test('手动掷骰可先生成空池，不生成主聊天消息，下一轮使用', async () => {
    const f = fixture(); f.state.triggerProbability = 0;
    const initialLength = f.ctx.chat.length;
    assert.equal(await f.d.rollNow(), true); assert.equal(f.ctx.chat.length, initialLength); assert.equal(f.prompt, '');
    const event = f.state.pendingEvent.event.id, calls = f.randomCalls;
    assert.equal(await f.d.rollNow(), true); assert.equal(f.randomCalls, calls);
    f.d.start('normal'); f.d.intercept('normal'); assert.match(f.prompt, /门外/);
    assert.equal(f.state.pendingEvent.event.id, event); reply(f); assert.equal(f.state.pendingEvent, null);
});
test('普通池同一楼层用完后不重复补，刷新仍保留批次，下一条有效正文允许更新', async () => {
    let batch = 0;
    const f = fixture({ request: async () => response(6, `批次${++batch}`) }); await prepare(f);
    assert.equal(f.state.eventPoolGenerationTurn, 1);
    await f.d.rollNow();
    for (let i = 0; i < 5; i++) assert.equal(await f.d.reroll(), true);
    assert.equal(f.state.eventPool.length, 0);
    assert.equal(await f.d.reroll(), false);
    assert.equal(f.requests, 1);
    f.d.discardPending(f.ctx, f.state);
    assert.equal(await f.d.rollNow(), false);
    f.ctx.chatMetadata = structuredClone(f.ctx.chatMetadata);
    f.d.switchChat();
    const restored = f.d.state();
    assert.equal(restored.poolGenerated, true);
    assert.equal(await f.d.refill(), false);
    assert.equal(f.requests, 1);
    f.ctx.chat.push({ mes: '新回复的正文', gen_finished: 'done' });
    assert.equal(await f.d.refill(), true);
    assert.equal(f.requests, 2); assert.equal(restored.eventPool.length, 6);
    assert.ok(restored.eventPool.every(event => event.title.startsWith('批次2')));
    assert.equal(restored.eventPoolGenerationTurn, 2);
    f.d.dispose();
});
test('只补池不要求重投时保留 pending，失败保留原池', async () => {
    let prefix = ''; const f = fixture({ request: async () => prefix === 'fail' ? 'invalid' : response(6, prefix) });
    await prepare(f); await f.d.rollNow(); const pending = f.state.pendingEvent.event.id;
    prefix = 'new'; assert.equal(await f.d.refill(true), true); assert.equal(f.state.pendingEvent.event.id, pending);
    assert.equal(f.state.eventPool.length, 6); assert.ok(f.state.eventPool.every(e => e.title.startsWith('new')));
    prefix = 'fail'; assert.equal(await f.d.refill(true), false); assert.equal(f.state.eventPool.length, 6);
});
test('聊天切换、分支、迟到副 AI 结果与主回复隔离', async () => {
    let resolve; const f = fixture({ request: async () => new Promise(r => { resolve = r; }) });
    const pending = f.d.refill(); await tick();
    assert.equal(f.requests, 1);
    const old = f.ctx;
    f.ctx = { ...old, chatId: 'B', chat: [{ is_user: true, mes: '另一个故事' }], chatMetadata: {} }; f.d.switchChat();
    resolve(response()); assert.equal(await pending, false); assert.equal(f.d.state().eventPool.length, 0); assert.equal(f.prompt, '');
    f.ctx = old; f.d.switchChat(); assert.equal(f.state.eventPool.length, 0);
    const copied = JSON.parse(JSON.stringify(old.chatMetadata));
    f.ctx = { ...old, chatId: 'branch', chatMetadata: copied }; f.d.switchChat();
    assert.equal(f.d.state().eventPool.length, 0); assert.equal(f.d.state().pendingEvent, null);
});
test('旧聊天主生成不能消费新聊天事件', async () => {
    const f = fixture(); await prepare(f); f.d.start('normal'); f.d.intercept('normal'); const a = f.state;
    f.ctx = { ...f.ctx, chatId: 'B', chatMetadata: {}, chat: [{ mes: '新聊天', is_user: true }] };
    const b = f.d.state(); b.enabled = true; reply(f);
    assert.ok(a.pendingEvent); assert.equal(b.recentEvent, null);
});
test('刷新后 pending、成功历史、未触发结果可恢复', async () => {
    const f = fixture(); await prepare(f); f.d.start('normal'); f.d.intercept('normal'); const original = f.prompt;
    f.ctx = JSON.parse(JSON.stringify(f.ctx));
    f.d.start('normal'); f.d.intercept('normal'); assert.equal(f.prompt, original); reply(f);
    f.ctx = JSON.parse(JSON.stringify(f.ctx));
    f.d.start('regenerate'); f.ctx.chat.pop(); f.d.intercept('regenerate'); assert.equal(f.prompt, original);
});
test('消息编辑/删除/swipe 清理过期池，保留有效重放决策', async () => {
    const f = fixture(); await prepare(f); await f.d.rollNow(); f.d.start('normal'); f.d.intercept('normal'); reply(f); f.d.end();
    const userIndex = f.ctx.chat.length - 2, key = f.ctx.chat[userIndex].extra[KEY].anchorId;
    f.d.invalidate('swipe', userIndex + 1); assert.equal(f.state.eventPool.length, 0); assert.ok(f.state.cycles[key]);
    f.d.invalidate('edit', userIndex); assert.equal(f.state.cycles[key], undefined);
    f.ctx.chat = []; f.d.invalidate('delete', 0); assert.equal(f.state.pendingEvent, null);
});
test('群聊同一用户回合只投放一次，swipe 重放不再消费', async () => {
    const f = fixture(); f.ctx.groupId = 'group1'; const state = f.d.state(); state.enabled = true; state.triggerProbability = 100;
    await prepare(f); f.d.start('normal'); f.d.intercept('normal'); const prompt = f.prompt; reply(f); f.d.end();
    f.d.start('normal'); f.d.intercept('normal'); assert.equal(f.prompt, ''); reply(f); f.d.end();
    f.d.start('swipe'); f.d.intercept('swipe'); assert.equal(f.prompt, ''); f.d.end();
    f.ctx.chat.pop(); // Return to the first member's response, which actually received the event.
    f.d.start('swipe'); f.d.intercept('swipe'); assert.equal(f.prompt, prompt); assert.equal(state.eventPool.length, 0);
    assert.equal(f.requests, 1);
});
test('副 AI 使用自己的模型和流式设置，保留原始 AbortSignal 且不继承主连接', async () => {
    const captured = [], signal = new AbortController().signal;
    const ctx = { mainApi: 'openai', chatCompletionSettings: { model: 'main-model' }, ChatCompletionService: {
        presetToGeneratePayload: () => assert.fail('不经过主连接转换器'),
        sendRequest: async (...args) => { captured.push(args); return { content: response() }; } } };
    const connection = { endpoint: 'https://example.com/v1', model: 'secondary', nonStreaming: true };
    const settings = { headerPreset };
    await requestPool(ctx, [{ role: 'user', content: '剧情' }], settings, signal, connection);
    assert.equal(captured.length, 1);
    assert.equal(captured[0][0].model, 'secondary'); assert.equal(captured[0][0].stream, false);
    assert.equal(captured[0][2], signal); assert.equal(ctx.chatCompletionSettings.model, 'main-model');
    await assert.rejects(requestPool(ctx, [], settings, signal), /API 地址/);
    assert.equal(captured.length, 1);
});
test('主聊天用 Text Completion 仍可走独立副 AI，缺少副模型时不发送', async () => {
    const signal = new AbortController().signal;
    let calls = 0;
    const ctx = { mainApi: 'textgenerationwebui',
        TextCompletionService: { sendRequest: () => assert.fail('不得使用主聊天服务') },
        ChatCompletionService: { async sendRequest(payload) {
            calls++; assert.equal(payload.messages[0].content, '规则');
            return { content: response() };
        } } };
    const connection = { endpoint: 'https://example.com/v1', model: 'secondary' };
    const messages = [{ role: 'system', content: '规则' }];
    assert.equal(await requestPool(ctx, messages, { headerPreset }, signal, connection), response());
    await assert.rejects(requestPool(ctx, messages, { headerPreset }, signal, { ...connection, model: '' }), /模型/);
    assert.equal(calls, 1);
});
test('Extension 加载、生成事件接线、重复安装和卸载不重复监听', () => {
    const handlers = new Map(); let hidden = '';
    const ctx = { setExtensionPrompt(_key, text) { hidden = text; }, saveMetadata() {}, chat: [{ is_user: true, mes: '门内聊天' }], chatId: 'A', characterId: 0, chatMetadata: {},
        eventSource: { on: (key, fn) => { const list = handlers.get(key) || []; list.push(fn); handlers.set(key, list); },
            removeListener: (key, fn) => handlers.set(key, (handlers.get(key) || []).filter(x => x !== fn)) },
        eventTypes: Object.fromEntries(['APP_READY','CHAT_CHANGED','CHAT_LOADED','GENERATION_STARTED','GENERATION_STOPPED','GENERATION_ENDED','MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_DELETED','MESSAGE_SWIPED','MESSAGE_SWIPE_DELETED','CHAT_RENAMED'].map(k => [k, k])) };
    const host = { getContext: () => ctx }, doc = { querySelector: () => null };
    const first = install(host, doc); const second = install(host, doc);
    assert.equal(first.director.disposed, true); assert.equal(handlers.get('GENERATION_STARTED').length, 1);
    assert.doesNotThrow(() => globalThis.randomEventDirectorInterceptor([], 10000, () => assert.fail('must never abort'), 'normal'));
    const state = second.director.state(); state.enabled = true; state.triggerProbability = 100; state.eventPool = parseEvents(response(), 6);
    handlers.get('GENERATION_STARTED')[0]('normal', {}, false);
    globalThis.randomEventDirectorInterceptor([], 10000, () => assert.fail('must never abort'), 'normal');
    assert.match(hidden, /private scene direction/); assert.equal(ctx.chat[0].mes, '门内聊天');
    ctx.chat.push({ is_user: false, mes: '门外一声响动。', gen_finished: 'done' });
    handlers.get('MESSAGE_RECEIVED')[0](1, 'normal');
    handlers.get('GENERATION_ENDED')[0](ctx.chat.length);
    assert.equal(state.pendingEvent, null); assert.equal(hidden, '');
    state.eventPool = 'corrupt';
    assert.doesNotThrow(() => handlers.get('GENERATION_STARTED')[0]('normal', {}, false));
    assert.doesNotThrow(() => globalThis.randomEventDirectorInterceptor([], 10000, () => assert.fail('must never abort'), 'normal'));
    assert.equal(hidden, '');
    second.dispose(); assert.ok([...handlers.values()].every(a => a.length === 0));
    assert.equal(globalThis.randomEventDirectorInterceptor, undefined);
});
test('损坏的事件池安全返回失败，不调用副 AI、不覆盖原数据', async () => {
    const f = fixture(); f.state.eventPool = 'corrupt'; assert.throws(() => f.d.state());
    assert.doesNotThrow(() => f.d.fail(new Error('读取失败')));
    assert.equal(await f.d.refill(), false);
    assert.equal(await f.d.refill(true), false);
    assert.equal(f.requests, 0); assert.equal(f.d.fill, null);
    assert.equal(f.state.eventPool, 'corrupt');
    assert.match(f.logs.at(-1)[1].message, /状态损坏/);
});
test('隐藏提示保留玩家行动边界', () => {
    assert.match(hiddenPrompt({ content: '门响了。' }), /不替玩家行动/);
});

test('旧存档含 poolLore: true 时原 4 玩法零 LoreCodexAPI 调用、不报错、不强切典籍模式', async () => {
    let toolCalls = 0;
    const prevApi = globalThis.LoreCodexAPI;
    globalThis.LoreCodexAPI = {
        apiVersion: 2,
        executeBookTool: () => { toolCalls++; throw new Error('不应调用 LoreCodexAPI'); },
        getBindingState: () => { toolCalls++; return { activeCorpusId: 'demo' }; },
    };
    try {
        for (const modePatch of [
            { visualPlay: 'calm', storyMode: false, progressionMode: false },
            { visualPlay: 'change', storyMode: false, progressionMode: false },
            { visualPlay: 'plot', storyMode: false, progressionMode: true },
            { storyMode: true, progressionMode: false, storyIndex: { version: 3, total: 1, storyMode: 'sandbox', characterMode: 'open', creativeMode: 'creative', materials: [] } },
        ]) {
            const f = fixture();
            f.ctx.chatMetadata[KEY] = {
                ...f.state,
                ...modePatch,
                poolLore: true,
                lorecodexMode: false,
            };
            const s = f.d.state();
            assert.equal(s.lorecodexMode, false);
            assert.equal('poolLore' in s, false);
            if (!modePatch.storyMode) {
                const msgs = await f.d.poolMessages(f.ctx, s, 6, new AbortController().signal);
                assert.ok(msgs.length > 0);
            }
        }
        assert.equal(toolCalls, 0);
    } finally {
        if (prevApi === undefined) delete globalThis.LoreCodexAPI;
        else globalThis.LoreCodexAPI = prevApi;
    }
});

test('典籍模式：三向预设桶切换不互踩，切出保留 lorecodexState', () => {
    const f = fixture();
    const s = f.state;
    const regularPreset = { ...s.directorPreset };
    f.d.applyPlay('dusk');
    assert.equal(s.storyMode, true);
    assert.equal(s.lorecodexMode, false);
    const duskPreset = { ...s.directorPreset };
    f.d.applyPlay('lorecodex');
    assert.equal(s.lorecodexMode, true);
    assert.equal(s.storyMode, false);
    assert.equal(s.directorPreset.id, 'builtin-lorecodex');
    s.lorecodexState.corpusId = 'demo-book';
    s.lorecodexState.canonCursorOrder = 7;
    s.lorecodexState.nodeStates.arc_1 = { status: 'done', order: 5, arcId: 'arc_1', title: '第一章', updatedFloor: 4 };
    f.d.applyPlay('calm');
    assert.equal(s.lorecodexMode, false);
    assert.equal(s.storyMode, false);
    assert.equal(s.directorPreset.id, regularPreset.id);
    assert.equal(s.storyDirectorPreset.id, duskPreset.id);
    assert.equal(s.lorecodexDirectorPreset.id, 'builtin-lorecodex');
    assert.equal(s.lorecodexState.canonCursorOrder, 7);
    assert.equal(s.lorecodexState.nodeStates.arc_1.status, 'done');
});

test('典籍模式：Swipe/删楼三层精确回滚与无损子模式切换', () => {
    const f = fixture();
    f.d.applyPlay('lorecodex');
    const s = f.state;
    const st = f.d.lorecodex.ensureState(f.ctx, s);
    st.corpusId = 'book-1';
    st.canonCursorOrder = 10;
    s.lorecodexSubMode = 'canon';

    // Submode handoff: canon -> semi -> sandbox -> canon keeps cursor and ledger intact.
    f.d.lorecodex.switchSubMode(f.ctx, s, 'semi');
    assert.equal(s.lorecodexSubMode, 'semi');
    assert.equal(st.canonCursorOrder, 10);
    f.d.lorecodex.switchSubMode(f.ctx, s, 'sandbox');
    assert.equal(s.lorecodexSubMode, 'sandbox');
    assert.equal(st.savedCanonCursorOrder, 10);
    assert.equal(st.phase, 'interlude');
    f.d.lorecodex.switchSubMode(f.ctx, s, 'canon');
    assert.equal(s.lorecodexSubMode, 'canon');
    assert.equal(st.canonCursorOrder, 10);

    // Finish a canon episode on floor 2, then delete floor 2 (lorecodexEpisode is now null).
    const longText = '这是一个足够长的有效正文段落。'.repeat(45);
    const msg = { is_user: false, mes: longText, gen_finished: 'done', extra: { [KEY]: { cycleKey: 'ck_floor_2' } } };
    f.ctx.chat.push(msg);
    const floorId = f.ctx.chat.length - 1;
    const track = { id: 'ep_1', event: { id: 'e1', title: '原典测试章', content: '测试', nodeId: 12, canonRef: { arcId: 'arc_11', nodeId: '12', order: 11 } }, turns: 1, baseTurns: 0, duration: 1, ending: 'fixed', floors: [], nextFloor: floorId };
    f.d.lorecodex.onFloorProgress(f.ctx, s, track, floorId, 'ck_floor_2', msg, true);
    assert.equal(st.canonCursorOrder, 11);
    assert.equal(st.nodeStates.arc_11.status, 'done');
    assert.equal(st.floorCheckpoints.length, 1);

    // Delete floor 2 and verify rollback restores cursor 10 and removes arc_11!
    f.ctx.chat.pop();
    f.d.lorecodex.reconcileAndRollback(f.ctx, s, 'delete', f.ctx.chat.length);
    assert.equal(st.canonCursorOrder, 10);
    assert.equal(st.nodeStates.arc_11, undefined);
    assert.equal(st.floorCheckpoints.length, 0);
});

