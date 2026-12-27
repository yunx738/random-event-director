import test from 'node:test';
import assert from 'node:assert/strict';
import { Director, poolPrompt } from '../engine.js';
import { Discussion, parseDiscussion } from '../discussion.js';
import { PERSONAS, PERSONA_PREFERENCES_KEY, DEFAULT_PERSONA, personaPrompt } from '../personas.js';
import { nativeHeaderReference, BUILTIN_HEADER_TEXT } from '../headers.js';
const events = prefix => JSON.stringify({ events: Array.from({ length: 3 }, (_, i) => ({ title: `${prefix}${i}`, content: `${prefix}情境${i}`, weight: 10 })) });
const answer = JSON.stringify({ reply: '可以让客人带来一条消息，你可以继续提想法。', summary: '客人消息；轻松日常，不强制玩家行动。' });
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(request) {
    let ctx = { chatId: 'A', characterId: 0, name1: '玩家', name2: '店主', characters: [{ avatar: 'a.png', description: '旅馆' }],
        chatMetadata: {}, extensionSettings: {}, chat: [{ mes: '开场白' }, { mes: '客人进店。', gen_finished: 'done' }, { is_user: true, mes: '休息一会儿。' }] }, id = 0, prompt = '';
    const headers = new Map([['初月', BUILTIN_HEADER_TEXT], ['替代头部', '保持 {{char}} 设定']]);
    ctx.getPresetManager = () => ({ getCompletionPresetByName: name => headers.has(name)
        ? { prompts: [{ identifier: 'main', role: 'system', content: headers.get(name) }] } : null });
    const requests = [], queue = [];
    const d = new Director({ context: () => ctx, request: async (...args) => { requests.push(args); return request ? request(...args)
        : args[1].some(m => m.content.includes('只输出 JSON：{"reply"')) ? answer : events(args[1].some(m => m.content.includes('玩家确认的本次剧情构想')) ? '方向' : '普通'); },
        inject: value => { prompt = value; }, persist: () => {}, changed: () => {}, log: () => {}, makeId: () => `id-${++id}`, rng: () => 0, defer: fn => queue.push(fn) });
    const chat = new Discussion(d), s = d.state();
    Object.assign(s, { enabled: true, headerPreset: nativeHeaderReference('初月'), triggerProbability: 100, targetCount: 3,
        injectionMode: 'system', forceInjection: false });
    return { d, chat, s, requests, queue, get ctx() { return ctx; }, set ctx(value) { ctx = value; }, get prompt() { return prompt; } };
}
async function guide(f) { await f.chat.send('希望轻松一点'); return f.chat.accept(f.s.discussion.proposal.id); }
function receive(f, type = 'normal') {
    f.ctx.chat.push({ is_user: false, mes: '客人走了进来。', gen_finished: 'done' });
    f.d.receive(f.ctx.chat.length - 1, type); f.d.end(type);
}

test('讨论解析兼容纯文本及长构想，拒绝空正文、非文本和接口错误', () => {
    assert.match(parseDiscussion(answer).reply, /客人/); assert.equal(parseDiscussion('```json\n' + answer + '\n```').summary, parseDiscussion(answer).summary);
    for (const text of ['{}', '普通文本']) assert.deepEqual(parseDiscussion(text), { reply: text, summary: '' });
    const noReply = '{"reply":"","summary":"x"}';
    assert.deepEqual(parseDiscussion(noReply), { reply: noReply, summary: 'x' });
    const long = { reply: 'a', summary: 'x'.repeat(2001) };
    assert.deepEqual(parseDiscussion(JSON.stringify(long)), long);
    assert.throws(() => parseDiscussion('  '), /未返回正文/);
    assert.throws(() => parseDiscussion({}), /不是文本/);
    assert.throws(() => parseDiscussion('{"error":{"message":"服务不可用"}}'), /服务不可用/);
});

test('初月头部用于小窗与事件生成，仍保留人设及独立 JSON 规则，不写入主聊天', async () => {
    const f = fixture(); const originalChat = structuredClone(f.ctx.chat);
    assert.equal(f.s.discussion.persona, 'chuyue');
    assert.equal(PERSONAS.find(p => p.id === DEFAULT_PERSONA).prompt, BUILTIN_HEADER_TEXT);
    assert.equal(poolPrompt(f.ctx, f.s, 3)[0].content, BUILTIN_HEADER_TEXT);
    assert.equal(await f.chat.send('希望有一点悬念'), true);
    const messages = f.requests[0][1];
    assert.equal(messages[0].content, BUILTIN_HEADER_TEXT);
    assert.ok(messages.some(m => m.content === personaPrompt(f.s.discussion.persona)));
    assert.ok(messages.some(m => m.content.includes('只输出 JSON：{"reply"')));
    assert.deepEqual(f.ctx.chat, originalChat); assert.ok(f.s.discussion.proposal);
    f.d.dispose();
});
test('讨论读取头部与当前剧情，AI 回复不进入主聊天，新输入自动拒绝旧总结', async () => {
    const f = fixture(); f.s.headerPreset = nativeHeaderReference('替代头部');
    const before = structuredClone(f.ctx.chat); await f.chat.send('偏日常'); const first = f.s.discussion.proposal.id;
    assert.deepEqual(f.ctx.chat, before); assert.equal(f.s.discussion.messages[1].role, 'assistant');
    assert.match(f.requests[0][1][0].content, /保持 店主/); assert.ok(f.requests[0][1].some(m => m.content.includes('休息一会儿')));
    await f.chat.send('再温和一点'); assert.notEqual(f.s.discussion.proposal.id, first); assert.throws(() => f.chat.accept(first));
    assert.ok(f.requests[1][1].some(m => m.role === 'assistant' && m.content.includes('客人')));
    f.chat.reject(f.s.discussion.proposal.id); assert.equal(f.s.discussion.proposal, null); assert.equal(f.s.discussion.guide, null);
});
test('确认方向替换原池并抽取一个候选，普通事件提示词不带方向', async () => {
    const f = fixture(); await f.d.refill(true); const normal = structuredClone(f.s.eventPool); await guide(f);
    const { pendingEvent, stagePoolGuideId, eventPool } = f.s;
    assert.equal(normal.length, 3); assert.ok(normal.every(e => e.title.startsWith('普通')));
    assert.equal(stagePoolGuideId, f.s.discussion.guide.id); assert.equal(pendingEvent.guideId, stagePoolGuideId);
    assert.equal(eventPool.length, 2); assert.ok([...eventPool, pendingEvent.event].every(e => e.title.startsWith('方向')));
    assert.ok(eventPool.every(e => e.id !== pendingEvent.event.id));
    assert.ok(f.requests.at(-1)[1].some(m => m.content.includes('客人消息；')));
    assert.ok(!JSON.stringify(poolPrompt(f.ctx, f.s, 3)).includes('客人消息；')); f.d.dispose();
});
test('已确认方向优先于概率，成功后清空；重生成沿用原事件，下一轮回到普通池', async () => {
    const f = fixture(); await f.d.refill(true); await guide(f);
    f.s.triggerProbability = 0; f.d.start(); f.d.intercept(); assert.match(f.prompt, /方向情境/);
    assert.ok(f.s.discussion.guide);
    const injection = f.prompt; receive(f); assert.equal(f.s.discussion.guide, null); assert.equal(f.s.discussion.lastUsed, '已使用');
    f.d.start('regenerate'); f.ctx.chat.pop(); f.d.intercept('regenerate'); assert.equal(f.prompt, injection);
    f.s.triggerProbability = 100; receive(f, 'regenerate');
    for (const task of f.queue.splice(0)) task();
    await tick(); assert.equal(f.s.discussion.guide, null); assert.equal(f.s.eventPool.length, 3);
    f.ctx.chat.push({ is_user: true, mes: '再继续。' }); f.d.start(); f.d.intercept(); assert.match(f.prompt, /普通情境/); assert.ok(!f.prompt.includes('方向情境')); f.d.dispose();
});
test('停止或部分主回复不消费方向，成功重试才清空', async () => {
    const f = fixture(); await guide(f); f.d.start(); f.d.intercept(); const original = f.prompt; f.d.stop();
    assert.ok(f.s.discussion.guide); f.d.start(); f.d.intercept(); assert.equal(f.prompt, original);
    f.ctx.chat.push({ is_user: false, mes: '未完成' }); f.d.receive(f.ctx.chat.length - 1); assert.ok(f.s.discussion.guide);
    f.ctx.chat.pop(); receive(f); assert.equal(f.s.discussion.guide, null); f.d.dispose();
});
test('方向失败不阻断主生成也不使用普通候选，换有效预设仍暂停，手动可重试', async () => {
    let retry = false;
    const f = fixture((_ctx, messages) => {
        if (messages.some(m => m.content.includes('只输出 JSON：{"reply"'))) return answer;
        if (!retry) throw new Error('测试接口错误');
        return events('重试方向');
    });
    f.s.eventPool = [{ id: 'ordinary', title: '普通', content: '普通池', weight: 10 }]; await guide(f);
    assert.match(f.s.generationFailure.message, /接口错误/); f.d.start(); f.d.intercept(); assert.equal(f.prompt, ''); assert.ok(f.s.discussion.guide); f.d.end();
    assert.equal(f.s.refillStopped, true); assert.equal(f.s.generationFailure.target, 'pool');
    const count = f.requests.length, guideId = f.s.discussion.guide.id;
    assert.equal(count, 2);
    f.d.applyHeader(nativeHeaderReference('替代头部')); await tick();
    assert.equal(f.requests.length, count); assert.match(f.s.generationFailure.message, /接口错误/);
    assert.equal(f.s.refillStopped, true); assert.equal(f.d.fill, null);
    f.d.update({ enabled: false }); f.d.update({ enabled: true }); await tick();
    assert.equal(f.requests.length, count); assert.equal(f.s.refillStopped, true);
    retry = true; assert.equal(await f.d.retryGeneration(), true);
    assert.equal(f.requests.length, count + 1); assert.match(f.requests.at(-1)[1][0].content, /保持 店主/);
    assert.equal(f.s.pendingEvent.guideId, guideId);
    assert.equal(f.s.discussion.error, ''); assert.equal(f.s.refillStopped, false); assert.equal(f.s.generationFailure, null);
    assert.match(f.s.pendingEvent.event.title, /重试方向/); f.d.dispose();
});
test('开启聊天会准备未暂停的构想，待用就绪后不重复请求', async () => {
    const f = fixture();
    f.d.update({ enabled: false });
    f.s.discussion.guide = { id: 'waiting', summary: '客人带来线索' };
    f.d.update({ enabled: true }); await tick();
    assert.equal(f.requests.length, 1);
    assert.equal(f.s.pendingEvent.guideId, 'waiting');
    f.d.update({ enabled: false }); f.d.update({ enabled: true }); await tick();
    assert.equal(f.requests.length, 1);
    assert.equal(f.s.pendingEvent.guideId, 'waiting');
    f.d.dispose();
});
test('方向预设缺失也记录失败并解除请求等待，自动设置变化不重试', async () => {
    const f = fixture(); await f.chat.send('轻松一些');
    f.s.headerPreset = { nativePresetName: '已删除的预设' };
    f.chat.accept(f.s.discussion.proposal.id); await tick();
    assert.equal(f.d.fill, null); assert.equal(f.s.refillStopped, true);
    assert.match(f.s.generationFailure.message, /预设不存在/);
    const failure = f.s.generationFailure;
    f.chat.settingsChanged(); await tick(); assert.equal(f.requests.length, 1);
    assert.equal(f.s.generationFailure, failure);
    f.s.headerPreset = nativeHeaderReference('初月'); assert.equal(await f.d.retryGeneration(), true);
    assert.equal(f.requests.length, 2); assert.equal(f.s.pendingEvent.guideId, f.s.discussion.guide.id); f.d.dispose();
});
test('切换角色或聊天后，迟到讨论及候选不能跨聊天保存', async () => {
    let complete; const f = fixture(() => new Promise(resolve => { complete = resolve; })); const task = f.chat.send('轻松'); const original = f.s;
    await tick(); assert.equal(f.requests.length, 1);
    f.ctx = { ...f.ctx, chatId: 'B', characterId: 1, characters: [{ avatar: 'a.png' }, { avatar: 'b.png' }], chatMetadata: {}, chat: [] }; f.d.switchChat(); complete(answer);
    assert.equal(await task, false); assert.equal(f.d.state().discussion.messages.length, 0); assert.equal(original.discussion.proposal, null);
    f.ctx = { ...f.ctx, chatId: 'A', characterId: 0, chatMetadata: { random_event_director_v1: original } }; f.d.switchChat();
    f.d.request = async () => answer; await f.chat.send('新的讨论'); assert.equal(original.discussion.messages.length, 3); f.d.dispose();
});
test('替换已确认方向时拒收旧候选，旧方向成功回合不能消费新方向', async () => {
    const f = fixture(); await guide(f); f.d.start(); f.d.intercept(); const oldGuide = f.s.discussion.guide.id; f.d.stop();
    await f.chat.send('换一个方向'); f.chat.accept(f.s.discussion.proposal.id); await tick(); const next = f.s.discussion.guide.id; assert.notEqual(next, oldGuide);
    f.d.start(); f.d.intercept(); receive(f); assert.equal(f.s.discussion.guide.id, next); f.d.dispose();
});
test('刷新恢复当前聊天的等待方向，取消方向与清空讨论独立', async () => {
    const f = fixture(); await guide(f); const metadata = JSON.parse(JSON.stringify(f.ctx.chatMetadata)); f.d.dispose();
    const g = fixture(); g.ctx = { ...g.ctx, chatMetadata: metadata }; const restored = g.d.state();
    assert.equal(restored.eventPool.length, 2); assert.equal(restored.pendingEvent.guideId, restored.discussion.guide.id);
    assert.equal(restored.pendingEvent.event.id, f.s.pendingEvent.event.id);
    g.chat.clearHistory(); assert.equal(restored.discussion.messages.length, 0); assert.ok(restored.discussion.guide);
    g.chat.cancelGuide(); assert.equal(restored.discussion.guide, null); assert.equal(restored.pendingEvent, null);
    assert.deepEqual(restored.eventPool, []); g.d.dispose();
});
test('停止讨论解除等待，失败不产生总结；更换设置取消旧请求', async () => {
    const f = fixture(() => new Promise(() => {})); const request = f.chat.send('想一想'); f.chat.stop(); assert.equal(await request, false);
    assert.equal(f.chat.chatTask, null); assert.equal(f.s.discussion.proposal, null);
    const later = f.chat.send('新的想法'); f.chat.settingsChanged(); assert.equal(await later, false); assert.equal(f.chat.chatTask, null); f.d.dispose();
});

test('四个人设明确小窗身份，覆盖头部身份且不进入事件请求', async () => {
    const f = fixture();
    for (const persona of PERSONAS) {
        f.chat.setPersona(persona.id);
        await f.chat.send('给我一个轻松的建议');
        const messages = f.requests.at(-1)[1];
        const identityIndex = messages.findIndex(m => m.content === personaPrompt(persona.id));
        assert.ok(identityIndex > 0); assert.equal(messages[0].content, BUILTIN_HEADER_TEXT);
        assert.equal(messages[identityIndex].role, 'system');
        assert.match(messages[identityIndex].content, /summary 字段始终用中性/);
        if (persona.id !== 'chuyue') {
            assert.ok(messages[identityIndex].content.includes(`你的身份是${persona.fullName}，不是初月`));
            assert.ok(!messages.some(m => m.content.startsWith('你是导演系统-初月')));
        }
        assert.equal(f.s.discussion.messages.at(-1).persona, persona.id);
    }
    assert.equal(f.s.discussion.messages[1].persona, 'chuyue');
    f.chat.accept(f.s.discussion.proposal.id); await tick();
    assert.ok(!f.requests.at(-1)[1].some(m => m.content.includes('小窗聊天人设：')));
    await f.d.refill(true);
    assert.ok(!f.requests.at(-1)[1].some(m => m.content.includes('小窗聊天人设：')));
    f.d.dispose();
});

test('切换人设保留历史、待确认总结、方向候选和已抽取事件', async () => {
    const f = fixture(); await guide(f);
    await f.d.rollNow(); await f.chat.send('再聊聊这次方向');
    const before = structuredClone(f.s.discussion), pending = structuredClone(f.s.pendingEvent);
    f.chat.setPersona('konata');
    assert.equal(f.s.discussion.persona, 'konata');
    for (const field of ['messages', 'proposal', 'guide']) assert.deepEqual(f.s.discussion[field], before[field]);
    assert.deepEqual(f.s.pendingEvent, pending);
    assert.throws(() => f.chat.setPersona('unknown'), /有效/);
    assert.equal(f.s.discussion.persona, 'konata'); f.d.dispose();
});

test('人设按聊天保存并恢复，默认选择只影响尚未设置的新聊天', async () => {
    const f = fixture(); f.chat.setPersona('konata'); await f.chat.send('谈谈剧情');
    const stored = JSON.parse(JSON.stringify(f.ctx.chatMetadata));
    f.ctx = { ...f.ctx, chatId: 'B', chatMetadata: {}, extensionSettings: { [PERSONA_PREFERENCES_KEY]: { defaultPersona: 'frieren' } } };
    f.d.switchChat(); assert.equal(f.d.state().discussion.persona, 'frieren');
    f.ctx.extensionSettings[PERSONA_PREFERENCES_KEY].defaultPersona = 'flandre';
    assert.equal(f.d.state().discussion.persona, 'frieren');
    f.ctx = { ...f.ctx, chatId: 'A', chatMetadata: stored }; f.d.switchChat();
    assert.equal(f.d.state().discussion.persona, 'konata');
    assert.equal(f.d.state().discussion.messages.at(-1).persona, 'konata');
    f.d.dispose();
});

test('等待回复时禁止换人设，停止后可切换，旧数据安全回退', async () => {
    let complete; const f = fixture(() => new Promise(resolve => { complete = resolve; }));
    const task = f.chat.send('给个建议'); await tick(); assert.equal(f.requests.length, 1);
    assert.throws(() => f.chat.setPersona('frieren'), /等待回复/);
    f.chat.stop(); complete(answer); assert.equal(await task, false);
    f.chat.setPersona('frieren'); assert.equal(f.s.discussion.persona, 'frieren');
    f.ctx.chatMetadata = JSON.parse(JSON.stringify(f.ctx.chatMetadata));
    f.ctx.chatMetadata.random_event_director_v1.discussion.persona = 'removed';
    assert.equal(f.d.state().discussion.persona, 'chuyue'); f.d.dispose();
});
