import test from 'node:test';
import assert from 'node:assert/strict';
import { Director, DEFAULT_SETTINGS_KEY, KEY } from '../engine.js';
import { install } from '../index.js';
import { nativeHeaderReference } from '../headers.js';
import { replyStamp, readEnding, peekAndStripDraftEndToken } from '../event-progress.js';
import { LoreCodexMode } from '../lorecodex-mode.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const LONG_PROSE = '夜雨落在青石巷口，众人收敛气息，静静观察檐下的微光变化。'.repeat(25);
const SHORT_PROSE = '太短。';
const API_SYMBOL = Symbol.for('st.auto-rewrite.api.v1');
const headerPreset = nativeHeaderReference('兼容测试预设');

function makeMockRewriteApi(options = {}) {
    const listeners = new Set();
    const state = {
        deferSet: new Set(),
        activeJob: null,
        subscribeCount: 0,
        unsubscribeCount: 0,
    };
    const api = {
        version: 1,
        isAutoEnabled: () => options.auto !== false,
        shouldDeferPostReply(index, opts) {
            if (!opts?.untilSettled) return false;
            return state.deferSet.has(Number(index));
        },
        getActiveJob: () => state.activeJob,
        subscribe(fn) {
            state.subscribeCount++;
            listeners.add(fn);
            return () => {
                state.unsubscribeCount++;
                listeners.delete(fn);
            };
        },
        emit(payload) {
            for (const fn of [...listeners]) fn(payload);
        },
        state,
    };
    return api;
}

function withRewriteGlobal(api, mode = 'global') {
    const prevProp = globalThis.AutoRewriteAPI;
    const prevSym = globalThis[API_SYMBOL];
    delete globalThis.AutoRewriteAPI;
    delete globalThis[API_SYMBOL];
    if (api) {
        if (mode === 'symbol') globalThis[API_SYMBOL] = api;
        else globalThis.AutoRewriteAPI = api;
    }
    return () => {
        if (prevProp === undefined) delete globalThis.AutoRewriteAPI;
        else globalThis.AutoRewriteAPI = prevProp;
        if (prevSym === undefined) delete globalThis[API_SYMBOL];
        else globalThis[API_SYMBOL] = prevSym;
    };
}

function makeFixture(mode = 'calm', extra = {}) {
    let ids = 0, prompt = '', refillCalls = 0, rngCalls = 0;
    const queue = [], traces = [];
    const ctx = {
        characterId: 0,
        characters: [{ avatar: 'a.png', description: '世界背景', personality: '沉稳' }],
        chatId: 'compat_chat',
        chatMetadata: { integrity: 'compat_int_1' },
        extensionSettings: {
            [DEFAULT_SETTINGS_KEY]: {
                setupVersion: 1,
                headerPreset,
                injectionMode: extra.injectionMode || 'system',
                targetCount: 4,
                triggerProbability: 100,
            },
        },
        extensionPrompts: {},
        setExtensionPrompt(key, value) {
            ctx.extensionPrompts[key] = { value };
        },
        getPresetManager: () => ({
            getCompletionPresetByName: () => ({
                prompts: [{ identifier: 'style', role: 'system', content: '测试叙事风格' }],
            }),
        }),
        saveMetadata() {},
        saveChat() {},
        saveSettingsDebounced() {},
        chat: [{ is_user: false, mes: '开场白。', gen_finished: 'init' }],
    };

    const d = new Director({
        context: () => ctx,
        request: async () => {
            refillCalls++;
            return JSON.stringify({
                events: [
                    { title: '后续事件A', content: '巷口传来轻响A' + (++ids) },
                    { title: '后续事件B', content: '巷口传来轻响B' + (++ids) },
                ],
            });
        },
        inject: text => { prompt = text; },
        persist: () => {},
        changed: () => {},
        log: () => {},
        rng: max => { rngCalls++; return 0; },
        makeId: () => `id_${++ids}`,
        defer: fn => queue.push(fn),
    });
    const origTrace = d.trace.bind(d);
    d.trace = (...args) => { traces.push(args); return origTrace(...args); };

    const s = d.state();
    Object.assign(s, {
        enabled: true,
        targetCount: 2,
        refillThreshold: 2,
        poolGenerated: true,
        eventPoolGenerationTurn: null,
        endingMode: extra.endingMode || 'smart',
        injectionMode: extra.injectionMode || 'system',
        forceInjection: extra.injectionMode === 'force',
        triggerProbability: extra.triggerProbability ?? 100,
        fixedRoundEnabled: Boolean(extra.fixedRoundEnabled),
        fixedRoundInterval: extra.fixedRoundInterval || 3,
        fixedRoundProgress: extra.fixedRoundProgress || 0,
        storyTurns: extra.turns || 2,
        majorEventTurns: extra.turns || 2,
        stageTurns: extra.turns || 2,
        lorecodexTurns: extra.turns || 2,
        progressionMode: mode === 'chain',
        progressionCycles: 2,
        storyMode: mode === 'story',
        lorecodexMode: mode === 'lorecodex' || mode === 'lorecodex-blank',
    });

    const event = {
        id: 'evt_1',
        title: '初遇之夜',
        content: '雨巷出现不明信使',
        severity: 'ordinary',
        weight: 10,
        doupoNode: 0,
        status: 'available',
    };
    s.eventPool = [event];

    if (mode === 'story') {
        assert.ok(d.story.select(ctx, s));
    } else if (mode === 'lorecodex') {
        const st = d.lorecodex.ensureState(ctx, s);
        st.canonCursorOrder = 1;
        st.interludeTurns = 0;
        st.turnsSinceLastEvent = 0;
        st.nodeStates = {};
        st.floorCheckpoints = [];
        s.lorecodexEpisode = {
            id: 'lc_ep_1',
            event: {
                id: 'lc_ev_1',
                title: '典籍节点',
                content: '正典交汇事件',
                canonRef: { arcId: 'arc_2', order: 2, title: '第二章' },
                nodeId: 2,
            },
            duration: extra.turns || 2,
            turns: extra.initialTurns || 0,
            baseTurns: extra.initialTurns || 0,
            startFloor: ctx.chat.length,
            nextFloor: ctx.chat.length,
            floors: [],
            endToken: '※CYABCDE※',
            ending: extra.endingMode || 'smart',
        };
    } else if (mode === 'lorecodex-blank') {
        const st = d.lorecodex.ensureState(ctx, s);
        st.canonCursorOrder = 1;
        st.interludeTurns = 0;
        st.turnsSinceLastEvent = 0;
        st.floorCheckpoints = [];
        s.lorecodexEpisode = null;
        s.eventPool = [];
    } else if (mode === 'chain') {
        s.progression = {
            id: 'prog_1',
            root: { ...event },
            event: { ...event },
            mechanismVersion: 2,
            revision: 1,
            started: true,
            stageIndex: 1,
            cycles: 2,
            duration: extra.turns || 2,
            stageDuration: extra.turns || 2,
            stageRemaining: extra.turns || 2,
            remaining: (extra.turns || 2) * 2,
            turns: 0,
            baseTurns: 0,
            startFloor: ctx.chat.length,
            nextFloor: ctx.chat.length,
            floors: [],
            endToken: '※CYCHAIN※',
            ending: extra.endingMode || 'smart',
        };
    }

    async function flush() {
        for (const fn of queue.splice(0)) fn();
        await tick();
    }

    function startTurn(userText = '我继续前行。') {
        ctx.chat.push({ is_user: true, mes: userText });
        d.start('normal');
        d.intercept('normal');
        return prompt;
    }

    function pushReply(mes, extraMsg = {}) {
        const msg = { is_user: false, mes, gen_finished: 'done', swipe_id: 0, swipes: [mes], swipe_info: [{ extra: {} }], ...extraMsg };
        ctx.chat.push(msg);
        const idx = ctx.chat.length - 1;
        d.receive(idx, 'normal');
        d.end('normal');
        return idx;
    }

    let refillAttempts = 0;
    const origRefill = d.refill.bind(d);
    d.refill = (...args) => { refillAttempts++; return origRefill(...args); };

    return {
        d, ctx, s, traces, flush, startTurn, pushReply,
        get prompt() { return prompt; },
        get refillCalls() { return refillCalls; },
        get refillAttempts() { return refillAttempts; },
        get rngCalls() { return rngCalls; },
    };
}

test('replyStamp 剥离 so-theater 与 bbs 快照后保持稳定指纹', () => {
    const base = { swipe_id: 1, gen_started: 't1', mes: '正文内容末尾保持不变。' };
    const withTheater = {
        ...base,
        mes: base.mes + '\n\n<!--so-theater:{"scene":"rain"}<!--/so-theater-->',
    };
    const withBbs = {
        ...base,
        mes: base.mes + '\n<bbs_items>{"a":1}</bbs_items>\n<bbs_vars>{"b":2}</bbs_vars>',
    };
    assert.equal(replyStamp(withTheater), replyStamp(base));
    assert.equal(replyStamp(withBbs), replyStamp(base));
});

test('readEnding 与 peekAndStripDraftEndToken 忽略 <pre> 块内令牌并干净抹除正文裸令牌', () => {
    const track = { endToken: '※CY12345※' };
    const preOnly = {
        swipe_id: 0,
        gen_started: 'g1',
        mes: '<pre>分析：本轮暂不输出 ※CY12345※，保留悬念。</pre>\n' + LONG_PROSE,
        swipes: ['<pre>分析：本轮暂不输出 ※CY12345※，保留悬念。</pre>\n' + LONG_PROSE],
        swipe_info: [{ extra: {} }],
    };
    assert.equal(peekAndStripDraftEndToken(preOnly, track), false);
    assert.equal(readEnding(track, preOnly), false);
    assert.ok(preOnly.mes.includes('<pre>分析：本轮暂不输出 ※CY12345※'));
    assert.equal(preOnly.extra?.chuyueEnd, undefined);

    const draftWithBodyToken = {
        swipe_id: 0,
        gen_started: 'g2',
        mes: '<pre>分析：此处提及 ※CY12345※</pre>\n※CY12345※' + LONG_PROSE,
        swipes: ['<pre>分析：此处提及 ※CY12345※</pre>\n※CY12345※' + LONG_PROSE],
        swipe_info: [{ extra: {} }],
    };
    assert.equal(peekAndStripDraftEndToken(draftWithBodyToken, track), true);
    assert.ok(!draftWithBodyToken.mes.replace(/<pre[\s\S]*?<\/pre>/gi, '').includes('※CY12345※'));
    assert.equal(draftWithBodyToken.extra?.chuyueEnd, undefined);
    assert.equal(draftWithBodyToken.swipe_info[0].extra?.chuyueEnd, undefined);
});

test('惰性订阅支持 late load + Symbol.for 查找，dispose 正确退订', async () => {
    const restore = withRewriteGlobal(null);
    try {
        const events = {
            APP_READY: 'APP_READY',
            GENERATION_STARTED: 'GENERATION_STARTED',
            GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
            GENERATION_ENDED: 'GENERATION_ENDED',
            MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
            CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
            MESSAGE_DELETED: 'MESSAGE_DELETED',
            MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        };
        const listeners = new Map();
        const bus = {
            on(name, fn) {
                if (!listeners.has(name)) listeners.set(name, []);
                listeners.get(name).push(fn);
            },
            removeListener(name, fn) {
                const list = listeners.get(name);
                if (!list) return;
                const i = list.indexOf(fn);
                if (i >= 0) list.splice(i, 1);
            },
            emit(name, ...args) {
                for (const fn of [...(listeners.get(name) || [])]) fn(...args);
            },
        };
        const ctx = {
            eventSource: bus,
            eventTypes: events,
            extensionSettings: { [DEFAULT_SETTINGS_KEY]: { setupVersion: 1, headerPreset, targetCount: 2, triggerProbability: 100 } },
            extensionPrompts: {},
            setExtensionPrompt(k, v) { ctx.extensionPrompts[k] = { value: v }; },
            saveSettingsDebounced() {},
            saveMetadata() {},
            chatId: 'late_chat',
            chatMetadata: { integrity: 'late_load' },
            chat: [{ is_user: false, mes: '开场白' }],
        };
        const host = { getContext: () => ctx };
        const doc = { readyState: 'complete', addEventListener() {}, removeEventListener() {} };
        const instance = install(host, doc);
        assert.equal(instance.director._rewriteApi, null);

        // Late load AutoRewriteAPI via Symbol.for
        const api = makeMockRewriteApi();
        globalThis[API_SYMBOL] = api;
        bus.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        assert.equal(api.state.subscribeCount, 1);

        // Idempotent re-checks
        bus.emit('MESSAGE_RECEIVED', 0, 'normal');
        bus.emit('GENERATION_ENDED', 'normal');
        assert.equal(api.state.subscribeCount, 1);

        instance.dispose();
        assert.equal(api.state.unsubscribeCount, 1);
    } finally {
        restore();
    }
});

test('自动重写成功：初稿暂缓不抢跑 refill，同楼 swipe 复用事件，定稿后精确推进 1 次并保留收尾令牌', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        const f = makeFixture('lorecodex', { endingMode: 'smart', turns: 2, initialTurns: 1 });
        const token = f.s.lorecodexEpisode.endToken;
        const p1 = f.startTurn();
        assert.ok(p1.includes(token));

        // Draft A arrives WITH endToken while rewrite is pending
        const draftIdx = f.ctx.chat.length;
        api.state.deferSet.add(draftIdx);
        const draftText = token + LONG_PROSE;
        f.pushReply(draftText, { gen_started: 'gs_1' });
        await f.flush();

        // Draft A stripped raw token, did NOT write chuyueEnd, did NOT advance, did NOT refill
        assert.ok(!f.ctx.chat[draftIdx].mes.includes(token));
        assert.equal(f.ctx.chat[draftIdx].extra?.chuyueEnd, undefined);
        assert.equal(f.s.lorecodexEpisode.turns, 1);
        assert.equal(f.s.lorecodexState.canonCursorOrder, 1);
        assert.equal(f.refillCalls, 0);
        assert.equal(f.d.deferredRewrite?.draftHadEndToken, true);

        // Inplace rewrite swipe runs: reuses same cycleKey & endToken without rolling dice
        const rngBefore = f.rngCalls;
        api.state.activeJob = { id: 'job_1', index: draftIdx, inplace: true, automatic: true };
        f.d.start('swipe', {});
        f.d.intercept('swipe');
        assert.equal(f.rngCalls, rngBefore);
        assert.ok(f.prompt.includes(token));

        // Rewrite B omits endToken (and mentions it only inside <pre>)
        const rewriteText = '<pre>已按初稿收尾</pre>\n' + LONG_PROSE + '润色后的结尾。';
        const msg = f.ctx.chat[draftIdx];
        msg.swipes.push(rewriteText);
        msg.swipe_info.push({ extra: {} });
        msg.swipe_id = 1;
        msg.mes = rewriteText;
        f.d.receive(draftIdx, 'swipe');
        f.d.end('swipe');
        // Still deferred until settled callback!
        assert.equal(f.s.lorecodexEpisode?.turns, 1);
        assert.equal(f.refillCalls, 0);

        // Tool continuation tail collapse delete (> draftIdx) must NOT wipe deferredRewrite
        f.d.invalidate('delete', draftIdx + 1, { deletedFromIndex: draftIdx + 1 });
        assert.ok(f.d.deferredRewrite);
        assert.equal(f.d.deferredRewrite.id, draftIdx);

        // Rewrite settles cleanly
        api.state.deferSet.delete(draftIdx);
        api.state.activeJob = null;
        api.emit({ settled: { id: 'job_1', index: draftIdx, inplace: true, automatic: true, stopped: false } });
        await f.flush();

        // Settled ONCE: episode ended, canonCursorOrder advanced 1 -> 2, chuyueEnd stamped for swipe_id 1
        assert.equal(f.s.lorecodexEpisode, null);
        assert.equal(f.s.lorecodexState.canonCursorOrder, 2);
        assert.ok(msg.extra?.chuyueEnd?.stamp.startsWith('1|'));
        assert.equal(readEnding({ endToken: token }, msg), true);
        // Appending so-theater snapshot afterwards keeps stamp valid
        msg.mes += '\n\n<!--so-theater:{"v":1}<!--/so-theater-->';
        assert.equal(readEnding({ endToken: token }, msg), true);
        assert.equal(f.refillAttempts, 1);
    } finally {
        restore();
    }
});

test('重写 <pre> 提及令牌不误判收尾', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        const f = makeFixture('story', { endingMode: 'smart', turns: 2 });
        const token = f.s.storyEpisode.endToken;
        f.startTurn();
        const idx = f.ctx.chat.length;
        api.state.deferSet.add(idx);
        f.pushReply(LONG_PROSE);
        await f.flush();

        const msg = f.ctx.chat[idx];
        msg.mes = `<pre>判断：本轮不输出 ${token}</pre>\n` + LONG_PROSE;
        api.state.deferSet.delete(idx);
        api.emit({ settled: { id: 'job_pre', index: idx, inplace: true, automatic: true, stopped: false } });
        await f.flush();

        assert.ok(f.s.storyEpisode);
        assert.equal(f.s.storyEpisode.turns, 1);
        assert.equal(msg.extra?.chuyueEnd, undefined);
    } finally {
        restore();
    }
});

test('自动重写失败 / 取消 / 用户停止：全部模式 0 推进，手动重试成功后一次性结算', async () => {
    const cases = [
        { name: '普通随机(fixedRound) 报错', mode: 'calm', extra: { fixedRoundEnabled: true, fixedRoundInterval: 3, fixedRoundProgress: 2 }, payload: { failed: { index: 2, reason: 'network_error' } } },
        { name: '黄昏模式 取消', mode: 'story', extra: { endingMode: 'smart', turns: 2 }, payload: { failed: { index: 2, cancelled: true, reason: 'cancelled' } } },
        { name: '命轨模式 用户停止', mode: 'chain', extra: { endingMode: 'smart', turns: 2 }, payload: { settled: { index: 2, inplace: true, automatic: true, stopped: true } } },
        { name: '典籍正典节点 报错', mode: 'lorecodex', extra: { endingMode: 'smart', turns: 2 }, payload: { failed: { index: 2, reason: 'timeout' } } },
        { name: '典籍空白幕 停止', mode: 'lorecodex-blank', extra: {}, payload: { settled: { index: 2, inplace: true, automatic: true, stopped: true } } },
    ];

    for (const tc of cases) {
        const api = makeMockRewriteApi();
        const restore = withRewriteGlobal(api);
        try {
            const f = makeFixture(tc.mode, tc.extra);
            const activeEp = () => f.s.lorecodexEpisode || f.s.storyEpisode || f.s.progression;
            const endToken = activeEp()?.endToken;
            f.startTurn();
            const idx = f.ctx.chat.length;
            api.state.deferSet.add(idx);
            const draftMes = endToken ? (endToken + LONG_PROSE) : LONG_PROSE;
            f.pushReply(draftMes);
            await f.flush();

            // Fail / stop rewrite
            api.state.deferSet.delete(idx);
            const payload = tc.payload.failed
                ? { failed: { ...tc.payload.failed, index: idx } }
                : { settled: { ...tc.payload.settled, index: idx } };
            api.emit(payload);
            await f.flush();

            // Assert ZERO advancement
            assert.equal(f.d.deferredRewrite, null, tc.name);
            assert.equal(f.refillAttempts, 0, tc.name + ' refillAttempts');
            assert.equal(f.refillCalls, 0, tc.name + ' refill');
            assert.equal(f.ctx.chat[idx].extra?.chuyueEnd, undefined, tc.name + ' chuyueEnd');
            if (tc.mode === 'calm') {
                assert.equal(f.s.fixedRoundProgress, 2, tc.name);
                assert.ok(f.s.pendingEvent, tc.name);
            } else if (tc.mode === 'lorecodex-blank') {
                assert.equal(f.s.lorecodexState.interludeTurns, 0, tc.name);
                assert.equal(f.s.lorecodexState.turnsSinceLastEvent, 0, tc.name);
                assert.equal(f.s.lorecodexState.floorCheckpoints.length, 0, tc.name);
            } else {
                const ep = activeEp();
                assert.ok(ep, tc.name + ' episode retained');
                assert.equal(ep.turns, 0, tc.name + ' turns');
                assert.equal(ep.stoppedFloor, idx, tc.name + ' stoppedFloor');
                if (tc.mode === 'lorecodex') assert.equal(f.s.lorecodexState.canonCursorOrder, 1, tc.name);
                // restoreTrack must NOT backfill the failed floor
                assert.equal(f.d.restoreTrack(idx, true), false, tc.name + ' restoreTrack blocked');
                assert.equal(ep.turns, 0, tc.name + ' turns after restoreTrack');
            }

            // Now user clicks Manual Retry Rewrite and succeeds!
            f.ctx.chat[idx].swipes.push(LONG_PROSE + '重试成功终稿。');
            f.ctx.chat[idx].swipe_info.push({ extra: {} });
            f.ctx.chat[idx].swipe_id = 1;
            f.ctx.chat[idx].mes = LONG_PROSE + '重试成功终稿。';
            api.emit({ settled: { id: 'retry_1', index: idx, inplace: true, automatic: false, stopped: false } });
            if (tc.mode === 'chain') {
                // Draft had endToken so retry immediately finishes stage 1 and enters awaitingNext
                assert.equal(f.s.progression.awaitingNext, true, tc.name + ' retry chain awaitingNext');
            }
            await f.flush();

            if (tc.mode === 'calm') {
                assert.equal(f.s.fixedRoundProgress, 0, tc.name + ' retry fixedRoundProgress');
                assert.equal(f.s.pendingEvent, null, tc.name + ' retry pendingEvent consumed');
            } else if (tc.mode === 'lorecodex-blank') {
                assert.equal(f.s.lorecodexState.interludeTurns, 1, tc.name + ' retry interludeTurns');
                assert.equal(f.s.lorecodexState.turnsSinceLastEvent, 1, tc.name + ' retry turnsSinceLastEvent');
            } else if (tc.mode === 'chain') {
                // After flush, refill either stays awaitingNext or advances to stage 2
                assert.ok(f.s.progression.awaitingNext || f.s.progression.stageIndex === 2, tc.name + ' retry chain stage progressed');
            } else {
                // Draft had endToken so retry finishes the episode cleanly
                assert.equal(activeEp(), null, tc.name + ' retry ended episode');
                if (tc.mode === 'lorecodex') assert.equal(f.s.lorecodexState.canonCursorOrder, 2, tc.name + ' retry canonCursorOrder');
            }
            assert.equal(f.refillAttempts, 1, tc.name + ' retry refill once');
        } finally {
            restore();
        }
    }
});

test('失败冻结后点击酒馆原生 Regenerate 复用同一事件且不沿用失败初稿的收尾标记', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        const f = makeFixture('lorecodex', { endingMode: 'smart', turns: 2, initialTurns: 1 });
        const token = f.s.lorecodexEpisode.endToken;
        f.startTurn();
        const idx = f.ctx.chat.length;
        api.state.deferSet.add(idx);
        f.pushReply(token + LONG_PROSE);
        await f.flush();

        api.state.deferSet.delete(idx);
        api.emit({ failed: { index: idx, reason: 'abort' } });
        await f.flush();

        const rngBefore = f.rngCalls;
        // Native regenerate (no active rewrite job)
        f.d.start('regenerate', {});
        f.d.intercept('regenerate');
        assert.equal(f.rngCalls, rngBefore);
        assert.ok(f.prompt.includes(token));

        f.ctx.chat[idx].mes = LONG_PROSE + '重新生成但不收尾。';
        f.d.receive(idx, 'regenerate');
        f.d.end('regenerate');
        await f.flush();

        assert.ok(f.s.lorecodexEpisode);
        assert.equal(f.s.lorecodexEpisode.turns, 2);
        assert.equal(f.s.lorecodexState.canonCursorOrder, 1);
    } finally {
        restore();
    }
});

test('孤儿挂起安全兜底：重写崩溃未发回调，发新消息时不偷算失败楼层', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        const f = makeFixture('story', { endingMode: 'smart', turns: 2 });
        f.startTurn('第一句');
        const idx = f.ctx.chat.length;
        api.state.deferSet.add(idx);
        f.pushReply(LONG_PROSE);
        await f.flush();
        assert.ok(f.d.deferredRewrite);

        // Rewrite plugin crashes and disappears without sending callback
        api.state.deferSet.clear();
        f.ctx.chat.push({ is_user: true, mes: '第二句' });
        f.d.start('normal');
        assert.equal(f.d.deferredRewrite, null);
        // Failed floor was NOT counted!
        assert.equal(f.s.storyEpisode.turns, 0);
    } finally {
        restore();
    }
});

test('短初稿重写变长可推进；长初稿重写变短不推进', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        // Short -> Long
        const f1 = makeFixture('story', { endingMode: 'fixed', turns: 2 });
        f1.startTurn();
        const i1 = f1.ctx.chat.length;
        api.state.deferSet.add(i1);
        f1.pushReply(SHORT_PROSE);
        f1.ctx.chat[i1].mes = LONG_PROSE;
        api.state.deferSet.delete(i1);
        api.emit({ settled: { index: i1, inplace: true, automatic: true, stopped: false } });
        await f1.flush();
        assert.equal(f1.s.storyEpisode.turns, 1);

        // Long -> Short
        const f2 = makeFixture('story', { endingMode: 'fixed', turns: 2 });
        f2.startTurn();
        const i2 = f2.ctx.chat.length;
        api.state.deferSet.add(i2);
        f2.pushReply(LONG_PROSE);
        f2.ctx.chat[i2].mes = SHORT_PROSE;
        api.state.deferSet.delete(i2);
        api.emit({ settled: { index: i2, inplace: true, automatic: true, stopped: false } });
        await f2.flush();
        assert.equal(f2.s.storyEpisode.turns, 0);
        assert.equal(f2.refillCalls, 0);
    } finally {
        restore();
    }
});

test('非 CC 回退重写路径隔离：不挂新 anchorId、不重掷骰、保持同一事件上下文、collapse 删除不误删状态', async () => {
    const api = makeMockRewriteApi();
    const restore = withRewriteGlobal(api);
    try {
        const events = {
            GENERATION_STARTED: 'GENERATION_STARTED',
            GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
            GENERATION_ENDED: 'GENERATION_ENDED',
            MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
            MESSAGE_DELETED: 'MESSAGE_DELETED',
            CHAT_COMPLETION_SETTINGS_READY: 'CHAT_COMPLETION_SETTINGS_READY',
        };
        const listeners = new Map();
        const bus = {
            on(name, fn) {
                if (!listeners.has(name)) listeners.set(name, []);
                listeners.get(name).push(fn);
            },
            removeListener() {},
            emit(name, ...args) {
                for (const fn of [...(listeners.get(name) || [])]) fn(...args);
            },
        };
        const ctx = {
            eventSource: bus,
            eventTypes: events,
            extensionSettings: { [DEFAULT_SETTINGS_KEY]: { setupVersion: 1, headerPreset, injectionMode: 'force', targetCount: 2, triggerProbability: 100 } },
            extensionPrompts: {},
            setExtensionPrompt(k, v) { ctx.extensionPrompts[k] = { value: v }; },
            saveSettingsDebounced() {},
            saveMetadata() {},
            saveChat() {},
            chatId: 'fallback_chat',
            chatMetadata: { integrity: 'fallback_int' },
            chat: [{ is_user: false, mes: '开场白' }],
        };
        const host = { getContext: () => ctx };
        const doc = { readyState: 'complete', addEventListener() {}, removeEventListener() {} };
        const instance = install(host, doc);
        const s = instance.director.state();
        Object.assign(s, {
            enabled: true,
            injectionMode: 'force',
            forceInjection: true,
            fixedRoundEnabled: false,
            triggerProbability: 100,
            poolGenerated: true,
            eventPool: [{ id: 'fb_e1', title: '回退事件', content: '回退测试事件内容', weight: 10, status: 'available' }],
        });
        let rngCalls = 0;
        instance.director.rng = () => { rngCalls++; return 0; };

        // Normal user turn
        const userMsg = { is_user: true, mes: '玩家发言' };
        ctx.chat.push(userMsg);
        bus.emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
        globalThis.randomEventDirectorInterceptor(ctx.chat, 0, () => {}, 'normal');
        const originalAnchor = userMsg.extra?.[KEY]?.anchorId;
        assert.ok(originalAnchor);
        const rngAfterFirstTurn = rngCalls;
        assert.ok(rngAfterFirstTurn >= 1);

        // Draft A arrives and is deferred
        const draftIdx = ctx.chat.length;
        api.state.deferSet.add(draftIdx);
        ctx.chat.push({ is_user: false, mes: LONG_PROSE, gen_finished: 'done' });
        bus.emit('MESSAGE_RECEIVED', draftIdx, 'normal');
        bus.emit('GENERATION_ENDED', 'normal');
        assert.ok(instance.director.deferredRewrite);
        assert.ok(s.pendingEvent);

        // Non-CC fallback rewrite appends temporary user feedback message and triggers automatic_trigger generation
        const tempFeedback = { is_user: true, mes: '请润色初稿', extra: { auto_rewrite_temporary: true } };
        ctx.chat.push(tempFeedback);
        api.state.activeJob = { id: 'fb_job', index: draftIdx, inplace: false, automatic: true };
        bus.emit('GENERATION_AFTER_COMMANDS', 'normal', { automatic_trigger: true }, false);
        // Must NOT attach anchorId or roll dice again!
        assert.equal(tempFeedback.extra?.[KEY]?.anchorId, undefined);
        assert.equal(rngCalls, rngAfterFirstTurn);
        assert.ok(s.pendingEvent);

        // Outgoing request keeps the same event injection context
        const payload = { type: 'normal', messages: [{ role: 'user', content: '请润色初稿' }] };
        bus.emit('CHAT_COMPLETION_SETTINGS_READY', payload);
        assert.ok(JSON.stringify(payload.messages).includes('回退测试事件内容'));

        // collapse() removes temporary tail message and emits MESSAGE_DELETED
        ctx.chat.pop();
        bus.emit('MESSAGE_DELETED', ctx.chat.length, { deletedFromIndex: ctx.chat.length });
        assert.ok(instance.director.deferredRewrite);
        assert.ok(s.cycles[originalAnchor]);

        // Finally settle
        api.state.deferSet.delete(draftIdx);
        api.state.activeJob = null;
        api.emit({ settled: { id: 'fb_job', index: draftIdx, inplace: false, automatic: true, stopped: false } });
        assert.equal(s.pendingEvent, null);
        assert.equal(s.cycles[originalAnchor].status, 'consumed');

        instance.dispose();
    } finally {
        restore();
    }
});
