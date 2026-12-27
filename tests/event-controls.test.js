import test from 'node:test';
import assert from 'node:assert/strict';
import { Director, config } from '../engine.js';
import { nativeHeaderReference } from '../headers.js';

function fixture() {
    let id = 0, calls = 0, prompt = '', randomCalls = 0, fail = false;
    const queued = [];
    const ctx = { chatId: 'A', characterId: 0, characters: [{ avatar: 'a.png' }], chatMetadata: {}, extensionSettings: {},
        chat: [{ mes: '开场白' }, { mes: '前情。', gen_finished: 'done' }] };
    ctx.getPresetManager = () => ({ getCompletionPresetByName: () => ({
        prompts: [{ identifier: 'main', role: 'system', content: '叙事风格' }],
    }) });
    const options = { context: () => ctx, inject: value => { prompt = value; }, persist() {}, changed() {}, defer: fn => queued.push(fn), log() {},
        rng: () => { randomCalls++; return 0; }, makeId: () => String(++id), request: async () => {
            calls++; if (fail) throw new Error('模拟生成失败');
            return JSON.stringify({ events: Array.from({ length: 6 }, (_, i) => ({ title: `新池-${calls}-${i}`, content: `新情境-${calls}-${i}`, weight: 10 })) });
        } };
    let d = new Director(options), s = d.state();
    Object.assign(s, { enabled: true, headerPreset: nativeHeaderReference('测试预设'), injectionMode: 'system', forceInjection: false,
        targetCount: 6, triggerProbability: 0, allowCrises: false, poolGenerated: true, eventPoolGenerationTurn: 1 });
    s.eventPool = Array.from({ length: 6 }, (_, i) => ({ id: `old-${i}`, title: `旧池-${i}`, content: `旧情境-${i}`, weight: 10, status: 'available' }));
    const start = () => { ctx.chat.push({ is_user: true, mes: `行动-${ctx.chat.length}` }); d.start('normal'); d.intercept('normal'); };
    const reply = (type = 'normal') => { ctx.chat.push({ mes: '完整正文', gen_finished: 'done' }); d.receive(ctx.chat.length - 1, type); d.end(type); };
    async function settle() {
        for (const task of queued.splice(0)) task();
        await new Promise(resolve => setImmediate(resolve));
    }
    return { ctx, start, reply, settle, get s() { return s; }, get d() { return d; }, get prompt() { return prompt; }, get calls() { return calls; }, get randomCalls() { return randomCalls; },
        fail() { fail = true; }, restore() {
            d.dispose(); ctx.chatMetadata = structuredClone(ctx.chatMetadata);
            d = new Director(options); s = d.state();
        }, dispose() { d.dispose(); } };
}

test('固定回合：默认关闭且间隔为 5，可设置并在首页持久化', () => {
    assert.equal(config().fixedRoundEnabled, false); assert.equal(config().fixedRoundInterval, 5);
    assert.equal(config({ fixedRoundInterval: 0 }).fixedRoundInterval, 1);
    assert.equal(config({ fixedRoundInterval: 1000 }).fixedRoundInterval, 100);
    const f = fixture(); try {
        f.ctx.chatId = null; f.d.update({ fixedRoundEnabled: true, fixedRoundInterval: 3 });
        assert.equal(f.d.settingsState().fixedRoundInterval, 3); assert.equal(f.d.settingsState().fixedRoundEnabled, true);
        f.ctx.chatId = 'B'; f.ctx.chatMetadata = {}; assert.equal(f.d.state().fixedRoundInterval, 3);
    } finally { f.dispose(); }
});

test('固定回合：第 4 轮后准备新池，第 5 轮才抽取，刷新保留计数，下一周期重新计数', async () => {
    const f = fixture(); try {
        f.d.update({ fixedRoundEnabled: true });
        for (let i = 1; i <= 4; i++) {
            f.start(); assert.equal(f.prompt, ''); f.reply(); await f.settle();
            assert.equal(f.s.fixedRoundProgress, i); assert.equal(f.calls, i === 4 ? 1 : 0);
        }
        assert.equal(f.randomCalls, 0); f.restore(); assert.equal(f.s.fixedRoundProgress, 4);
        f.start(); assert.match(f.prompt, /新情境-1-/); assert.doesNotMatch(f.prompt, /旧情境/); assert.equal(f.randomCalls, 1);
        f.reply(); await f.settle(); assert.equal(f.s.fixedRoundProgress, 0);
        f.start(); assert.equal(f.prompt, ''); f.reply(); await f.settle(); assert.equal(f.s.fixedRoundProgress, 1);
        assert.equal(f.calls, 1);
    } finally { f.dispose(); }
});

test('固定回合：静默、预览、失败不增加计数；成功重生成同回合只计一次', async () => {
    const f = fixture(); try {
        f.d.update({ fixedRoundEnabled: true, fixedRoundInterval: 2 });
        f.start(); f.reply(); await f.settle(); assert.equal(f.s.fixedRoundProgress, 1);
        f.d.start('quiet'); f.d.intercept('quiet'); f.d.start('normal', {}, true); assert.equal(f.s.fixedRoundProgress, 1);
        f.start(); const event = f.s.pendingEvent.event; f.d.stop(true); assert.equal(f.s.fixedRoundProgress, 1);
        f.d.start('regenerate'); f.d.intercept('regenerate'); assert.equal(f.s.pendingEvent.event, event);
        f.d.requestChecked({ readable: true, found: true }, true);
        f.reply('regenerate'); assert.equal(f.s.fixedRoundProgress, 0);
        f.d.start('regenerate'); f.ctx.chat.pop(); f.d.intercept('regenerate'); f.reply('regenerate');
        await f.settle(); assert.equal(f.s.fixedRoundProgress, 0); assert.equal(f.calls, 1);
    } finally { f.dispose(); }
});

test('固定回合：修改间隔或关闭重置计数；关闭后恢复原概率', async () => {
    const f = fixture(); try {
        f.d.update({ fixedRoundEnabled: true, fixedRoundInterval: 2 }); f.start(); f.reply();
        f.d.update({ fixedRoundInterval: 1 }); await f.settle(); assert.equal(f.s.fixedRoundProgress, 0);
        f.start(); assert.ok(f.prompt); f.reply();
        f.d.update({ fixedRoundEnabled: false }); f.start(); assert.equal(f.prompt, ''); assert.equal(f.randomCalls, 2);
    } finally { f.dispose(); }
});

test('固定回合：切换角色的计数独立，切走后不误用上一聊天的准备任务', async () => {
    const f = fixture(); try {
        f.d.update({ fixedRoundEnabled: true, fixedRoundInterval: 2 }); f.start(); f.reply(); const originalMetadata = f.ctx.chatMetadata;
        f.ctx.chatId = 'B'; f.ctx.chatMetadata = {}; f.d.switchChat(); await f.settle(); assert.equal(f.d.state().fixedRoundProgress, 0); assert.equal(f.calls, 0);
        f.ctx.chatId = 'A'; f.ctx.chatMetadata = originalMetadata; f.d.switchChat(); assert.equal(f.d.state().fixedRoundProgress, 1);
        f.s.eventPool = []; f.start(); assert.equal(f.prompt, ''); f.reply(); assert.equal(f.s.fixedRoundProgress, 0); assert.equal(f.calls, 0);
    } finally { f.dispose(); }
});

test('重投：丢弃当前事件，从剩余候选抽取，始终不调用副 AI；空池保留当前事件', async () => {
    const f = fixture(); try {
        await f.d.rollNow(); const first = f.s.pendingEvent.event;
        assert.equal(await f.d.reroll(), true); assert.notEqual(f.s.pendingEvent.event.id, first.id);
        assert.equal(first.status, 'discarded'); assert.equal(f.s.eventPool.length, 4); assert.equal(f.calls, 0);
        const current = f.s.pendingEvent;
        f.s.eventPool = []; assert.equal(await f.d.reroll(), false);
        assert.equal(f.s.pendingEvent, current); assert.equal(current.event.status, 'pending'); assert.equal(f.calls, 0);
    } finally { f.dispose(); }
});

test('重投：失败回合已绑定的事件可替换，后续重生成只使用新事件', async () => {
    const f = fixture(); try {
        await f.d.rollNow(); f.start(); const old = f.s.pendingEvent.event, key = f.s.pendingEvent.cycleKey;
        assert.equal(await f.d.reroll(), false); assert.equal(f.s.pendingEvent.event, old); // Busy generation is protected.
        f.d.stop(true); assert.equal(await f.d.reroll(), true); const next = f.s.pendingEvent.event;
        assert.notEqual(next.id, old.id); assert.equal(f.s.pendingEvent.cycleKey, key); assert.equal(f.s.cycles[key].event, next);
        f.d.start('regenerate'); f.d.intercept('regenerate'); assert.ok(f.prompt.includes(next.content)); assert.ok(!f.prompt.includes(old.content));
    } finally { f.dispose(); }
});

test('重投：方向候选同样废弃旧事件，候选用完不自动重新生成方向', async () => {
    const f = fixture(); try {
        f.s.discussion.guide = { id: 'guide', summary: '方向' };
        f.s.stagePoolGuideId = 'guide'; f.s.eventPool = f.s.eventPool.slice(0, 2);
        await f.d.rollNow(); const old = f.s.pendingEvent.event;
        assert.equal(await f.d.reroll(), true); assert.notEqual(f.s.pendingEvent.event.id, old.id);
        const current = f.s.pendingEvent;
        assert.equal(current.guideId, 'guide'); assert.equal(old.status, 'discarded'); assert.deepEqual(f.s.eventPool, []);
        assert.equal(await f.d.reroll(), false); assert.equal(f.s.pendingEvent, current); assert.equal(f.calls, 0);
    } finally { f.dispose(); }
});

test('重新生成：成功后替换待用事件，失败保留上次有效池与待用事件并暂停', async () => {
    const f = fixture(); try {
        await f.d.rollNow(); const pending = f.s.pendingEvent;
        assert.equal(await f.d.regeneratePool(), true); assert.equal(f.calls, 1);
        const current = f.s.pendingEvent, candidates = structuredClone(f.s.eventPool);
        assert.notEqual(current, pending); assert.equal(pending.event.status, 'discarded');
        assert.equal(candidates.length, 5); assert.ok([...candidates, current.event].every(event => event.title.startsWith('新池-1-')));
        f.fail(); assert.equal(await f.d.regeneratePool(), false); assert.equal(f.calls, 2);
        assert.deepEqual(f.s.eventPool, candidates); assert.equal(f.s.pendingEvent, current); assert.equal(f.s.refillStopped, true);
        assert.equal(await f.d.refill(), false); assert.equal(f.calls, 2);
    } finally { f.dispose(); }
});
