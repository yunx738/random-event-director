import test from 'node:test';
import assert from 'node:assert/strict';

import {
    LIBRARIAN_TIMEOUT_MS,
    probeLoreCodex,
    listAvailableCorpora,
    sampleWindow,
    dedupeCrossSource,
    askLibrarianGuarded,
    buildLibrarianQueries,
    mergeLibrarianIntoBundle,
    installV1PassiveCache,
} from '../lorecodex-bridge.js';

import {
    LORECODEX_SOURCE_RULE,
    calibrateScale,
    detectNarrativePhase,
    assignSlotMotifs,
    validateLoreCodexEvent,
    LORECODEX_INSPIRATION_PROFILES,
    lorecodexInspirationProfile,
    lorecodexPrompt,
    lorecodexDirectorReminder,
    buildPoolMessages,
    buildUnlockMessages,
    verifyUnlockQuotes,
    buildEpisodeInjection,
} from '../lorecodex-writing.js';

const SPRING_STYLE = {
    couplingMode: 'micro_subtext_interiority',
    metrics: {
        tensionPct: 12,
        breathingPct: 78,
        combatPerK: 0.1,
        dialogueRatio: 0.48,
        topTones: ['温情/日常', '心理/独白'],
        isSubtextInteriorityCoupled: true,
    },
    antiOocTaboos: ['严禁突兀暴力爆发'],
    exemplars: [{ nodeId: 's1', order: 2, title: '窗边对话', excerpt: '一罐微温的罐装咖啡被轻轻推过桌面，谁也没有先开口。' }],
};

const BATTLE_STYLE = {
    couplingMode: 'grounded_narrative',
    metrics: {
        tensionPct: 78,
        breathingPct: 15,
        combatPerK: 5.2,
        dialogueRatio: 0.5,
        topTones: ['战斗/危机', '叙事/剧情'],
    },
};

test('probeLoreCodex: 准确识别 none / opted_out / v1 / v2 四态且零 TypeError', () => {
    // 1. none
    const pNone = probeLoreCodex({});
    assert.equal(pNone.tier, 'none');
    assert.equal(pNone.ok, false);

    // 2. opted_out via extensionSettings
    const pOpt1 = probeLoreCodex({
        Luker: { getContext: () => ({ extensionSettings: { st_tree_lore: { corpus: '__none__' } } }) },
        LoreCodexAPI: { apiVersion: 2, executeBookTool: async () => ({}), getBindingState: () => ({ activeCorpusId: 'bookA' }) },
    });
    assert.equal(pOpt1.tier, 'opted_out');
    assert.equal(pOpt1.ok, false);

    // 3. opted_out via binding activeCorpusId === '__none__'
    const pOpt2 = probeLoreCodex({
        LoreCodexAPI: { apiVersion: 2, executeBookTool: async () => ({}), getBindingState: () => ({ activeCorpusId: '__none__' }) },
    });
    assert.equal(pOpt2.tier, 'opted_out');
    assert.equal(pOpt2.ok, false);

    // 4. v1 passive fallback
    const pV1 = probeLoreCodex({
        LoreCodex: { apiVersion: 1, registerProcessor: () => {} },
    });
    assert.equal(pV1.tier, 'v1');
    assert.equal(pV1.ok, true);
    assert.equal(pV1.capabilities.passiveOnly, true);

    // 5. v2 with throwing getBindingState should still not throw TypeError
    const pV2Bad = probeLoreCodex({
        LoreCodexAPI: {
            apiVersion: 2,
            executeBookTool: async () => ({}),
            getBindingState: () => { throw new Error('boom'); },
        },
    });
    assert.equal(pV2Bad.tier, 'v2');
    assert.equal(pV2Bad.ok, true);
    assert.equal(pV2Bad.corpusId, '');
});

test('installV1PassiveCache 与 sampleWindow v1 只读缓存降级（幂等注册）', async () => {
    const processors = [];
    const host = {
        LoreCodex: {
            apiVersion: 1,
            registerProcessor: proc => processors.push(proc),
        },
    };
    const r1 = installV1PassiveCache(host);
    const r2 = installV1PassiveCache(host);
    assert.equal(r1.installed, true);
    assert.equal(r2.installed, true);
    assert.equal(processors.length, 1);

    processors[0].process({
        scenes: [{ node_id: 'n1', arc_title: '旧章', order: 2, title: '茶屋初遇', summary: '雨夜避雨', characters: ['陆川', '周宁'], excerpt: '檐下雨声淅沥。' }],
        characters: [{ name: '陆川', body: '冷静敏锐的调查者' }],
    });

    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'semi', lorecodexState: { canonCursorOrder: 2 } },
    });
    assert.equal(bundle.tier, 'v1');
    assert.equal(bundle.ok, true);
    assert.ok(bundle.meta.fallbacksUsed.includes('v1_passive_cache'));
    assert.equal(bundle.pastBucket.recentUnlockedScenes.length, 1);
    assert.equal(bundle.castAndWorldBucket.characters[0].name, '陆川');
    assert.equal(bundle.castAndWorldBucket.characterPairs.length, 1);
    assert.equal(bundle.castAndWorldBucket.characterPairs[0].source, 'co_occurrence');
});

test('listAvailableCorpora: 过滤 __none__ 与空项，安全应对 null 返回', async () => {
    const bad = await listAvailableCorpora({
        LoreCodexAPI: { apiVersion: 2, executeBookTool: async () => ({}), listCorpora: async () => null },
    });
    assert.deepEqual(bad, []);

    const list = await listAvailableCorpora({
        LoreCodexAPI: {
            apiVersion: 2,
            executeBookTool: async () => ({}),
            listCorpora: async () => [
                { id: '__none__', name: '停用' },
                { id: '', name: '无效' },
                { id: 'chronicle', name: '北城志', description: '悬疑群像', maxOrderAvailable: 30, defaultMaxOrder: 10, orderLabel: '卷章' },
            ],
        },
    });
    assert.equal(list.length, 1);
    assert.deepEqual(list[0], {
        id: 'chronicle',
        name: '北城志',
        description: '悬疑群像',
        maxOrderAvailable: 30,
        defaultMaxOrder: 10,
        orderLabel: '卷章',
    });
});

test('sampleWindow (增强版 v2): 优先调用 lore_get_window + getCorpusMeta，拉取充实 futureBucket 且剔除 XML/res.text', async () => {
    const calls = [];
    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            capabilities: {
                supportsStructuredTimeline: true,
                supportsCorpusMeta: true,
                supportsLoreWindow: true,
                supportsStrictSpoilerGate: true,
            },
            getBindingState: () => ({ activeCorpusId: 'chronicle', activeCorpusName: '北城志', localMode: true, effectiveMaxOrder: 12 }),
            getPlanningMetadata: async () => ({
                corpusName: '北城志',
                authorStyle: BATTLE_STYLE,
                temporalGate: { orderLabel: '章节进度', lookaheadAnchors: [{ arcId: 'arc_15', order: 15, title: '北城拍卖会', preconditionHint: '需先获得铜印线索' }] },
            }),
            getCorpusMeta: async () => ({
                ok: true,
                corpusId: 'chronicle',
                corpusName: '北城志',
                worldPremise: '蒸汽与古纸并存的港口城市。',
                aliases: [{ name: '陆川', aliases: ['小陆'] }],
                glossary: [{ term: '北城商会', desc: '掌控拍卖与海运' }],
                toneRoutingHints: '重视证据链与人物动机。',
                spoilerGate: { order_label: '章节进度' },
                graphData: [{ s: '陆川', r: '暗查', o: '秦婆', w: 0.9 }],
            }),
            executeBookTool: async (tool, args, opts) => {
                calls.push({ tool, args, opts });
                if (tool === 'lore_get_overview') {
                    return {
                        ok: true,
                        unlockedArcs: [{ arc_id: 'arc_12', order: 12, title: '雨夜库房', description: '铜印失窃半枚', characters: ['陆川', '周宁'], tone_tags: ['权谋/悬疑'], isLore: false }],
                        upcomingArcs: [{ arc_id: 'arc_15', order: 15, title: '北城拍卖会', description: '假账本与旧印将现身', characters: ['秦婆', '苏晏'], key_items: ['暗红封蜡', '旧账本'], tone_tags: ['权谋/悬疑'], isLore: false }],
                        loreArcs: [{ arc_id: 'lore_city', order: null, title: '北城规矩', description: '夜间宵禁', isLore: true }],
                        characters: ['陆川', '周宁', '秦婆', '苏晏'],
                        text: '<lorecodex_oracle_orchestration>MUST FOLLOW</lorecodex_oracle_orchestration>',
                    };
                }
                if (tool === 'lore_get_window') {
                    return {
                        ok: true,
                        scenes: [
                            { node_id: 'sc_12_1', arc_id: 'arc_12', arc_title: '雨夜库房', order: 12, title: '台阶拾表', summary: '库房雨夜收尾', characters: ['陆川', '周宁'], isFuture: false },
                            { node_id: 'sc_15_1', arc_id: 'arc_15', arc_title: '北城拍卖会', order: 15, title: '红蜡封函', summary: '秦婆提前转交伪造名录', characters: ['秦婆', '苏晏'], key_items: ['暗红封蜡'], directorBrief: '幕后提示：拍卖前夜有人暗中调换名录。<lorecodex_oracle_orchestration>BAD</lorecodex_oracle_orchestration>', isFuture: true },
                        ],
                    };
                }
                if (tool === 'lore_get_character') {
                    return {
                        ok: true,
                        name: args.name,
                        aliases: [args.name],
                        canonProfiles: [{ name: args.name, body: `${args.name}当前性格克制，守诺重义。` }],
                        unlockedAppearances: [{ node_id: 'sc_12_1', order: 12, title: '台阶拾表', summary: '雨夜追查' }],
                        futureAppearances: [{ node_id: 'sc_15_1', arc_id: 'arc_15', arc_title: '北城拍卖会', order: 15, title: '红蜡封函', summary: '在拍卖厅外截获信使' }],
                        wikiPages: [{ title: '未来结局', order: 99, isFuture: true, body: '剧透：终章成为盟主！' }],
                        hiddenFutureNotes: ['后续仍有戏份'],
                        text: 'SHOULD_NOT_BE_INCLUDED',
                    };
                }
                return { ok: true, hits: [] };
            },
        },
    };

    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'semi', lorecodexState: { corpusId: 'chronicle', canonCursorOrder: 12 } },
        recentContext: { scene: { characters: ['陆川'], location: '档案室' }, recentText: '陆川正站在雨夜后的档案室走廊。' },
    });

    assert.equal(bundle.tier, 'v2');
    assert.equal(bundle.ok, true);
    assert.ok(calls.some(c => c.tool === 'lore_get_window' && c.args.includeFutureExcerpts === true && !c.opts.strictSpoilerGate));
    assert.ok(calls.some(c => c.tool === 'lore_get_character' && !c.opts.strictSpoilerGate));

    // Future bucket keeps upcoming horizon without onionLockMode / forDirectorOnly / mechanical invariants
    assert.equal(bundle.futureBucket.onionLockMode, undefined);
    assert.equal(bundle.futureBucket.lookaheadAnchors.length, 1);
    assert.deepEqual(bundle.futureBucket.lookaheadAnchors[0].keyItems, ['暗红封蜡', '旧账本']);
    assert.equal(bundle.futureBucket.upcomingScenes.length, 1);
    assert.equal(bundle.futureBucket.upcomingScenes[0].forDirectorOnly, undefined);
    assert.ok(bundle.futureBucket.upcomingScenes[0].directorBrief.includes('调换名录'));
    assert.ok(!bundle.futureBucket.upcomingScenes[0].directorBrief.includes('lorecodex_oracle_orchestration'));
    assert.equal(bundle.futureBucket.futureAppearances.length, 1);
    assert.equal(bundle.futureBucket.futureInvariants.length, 0);

    // Character keeps full canonProfiles/wikiPages intact without stripping later chapters
    const lu = bundle.castAndWorldBucket.characters[0];
    assert.ok(lu.summaryBody.includes('当前性格克制'));
    assert.equal(lu.unlockedAppearances.length, 1);
    assert.equal(lu.futureAppearances.length, 1);
    assert.equal(lu.hasFutureArcs, true);

    // Graph pairs + corpusMeta
    assert.equal(bundle.castAndWorldBucket.characterPairs[0].source, 'graph');
    assert.equal(bundle.castAndWorldBucket.glossary.length, 1);
    assert.equal(bundle.castAndWorldBucket.aliases.length, 1);
    assert.equal(bundle.chapters.length, 2);

    // Ensure no raw XML or res.text leaked anywhere
    const serialized = JSON.stringify(bundle);
    assert.ok(!serialized.includes('SHOULD_NOT_BE_INCLUDED'));
    assert.ok(!serialized.includes('MUST FOLLOW'));
    assert.ok(!serialized.includes('lorecodex_oracle_orchestration'));
});

test('sampleWindow (未升级旧版 v2 回退 + 4 大残缺兜底): 跨大章空档仍能拿到未来脉络', async () => {
    const calledTools = [];
    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            capabilities: {},
            getBindingState: () => ({ activeCorpusId: 'legacy', activeCorpusName: '残缺书库', localMode: false, effectiveMaxOrder: 10 }),
            getPlanningMetadata: async () => ({ corpusName: '残缺书库', authorStyle: null, temporalGate: {} }),
            executeBookTool: async (tool, args) => {
                calledTools.push(tool);
                if (tool === 'lore_get_overview') {
                    return {
                        ok: true,
                        unlockedArcs: [{ arc_id: 'a10', order: 10, title: '旧案落幕' }],
                        // Wide gap: order 25 > 10 + 4!
                        upcomingArcs: [{ arc_id: 'a25', order: 25, title: '远方风暴', description: '风暴将至' }],
                        characters: ['甲', '乙'],
                    };
                }
                if (tool === 'lore_get_arc_scenes') {
                    if (args.arc_id === 'a10') {
                        return { ok: true, arc_id: 'a10', title: '旧案落幕', scenes: [{ node_id: 'n10', order: 10, title: '雨后', summary: '休整', characters: ['甲', '乙'] }] };
                    }
                    return { ok: true, arc_id: 'a25', title: '远方风暴', scenes: [{ node_id: 'n25', order: 25, title: '起风', summary: '异变前奏', characters: ['甲', '丙'] }] };
                }
                if (tool === 'lore_get_character') {
                    return {
                        ok: true,
                        name: args.name,
                        canonProfiles: [],
                        wikiPages: [],
                        unlockedAppearances: [{ node_id: 'n10', order: 10, title: '雨后', summary: '与乙交谈' }],
                        futureAppearances: [{ node_id: 'n25', arc_id: 'a25', arc_title: '远方风暴', order: 25, title: '起风', summary: '现身北门' }],
                    };
                }
                if (tool === 'lore_grep') {
                    return { ok: true, hits: [{ node_id: 'n10', order: 10, isFuture: false, excerpt: '' }] };
                }
                if (tool === 'lore_read_scene') {
                    return { ok: true, blocked: false, prose: '远程回源取回的正文片段内容足够长用于校验。' };
                }
                return { ok: false };
            },
        },
    };

    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'canon', lorecodexState: { corpusId: 'legacy', canonCursorOrder: 10 } },
        recentContext: { scene: { characters: ['甲'], location: '雨后' } },
    });

    assert.equal(bundle.ok, true);
    assert.ok(calledTools.includes('lore_get_arc_scenes'));
    assert.ok(calledTools.includes('lore_read_scene'));
    assert.equal(bundle.futureBucket.lookaheadAnchors[0].arcId, 'a25');
    assert.equal(bundle.futureBucket.upcomingScenes[0].nodeId, 'n25');
    assert.equal(bundle.futureBucket.futureAppearances[0].nodeId, 'n25');
    assert.equal(bundle.pastBucket.recentUnlockedScenes[0].excerpt, '远程回源取回的正文片段内容足够长用于校验。');
    assert.ok(bundle.meta.fallbacksUsed.includes('no_tone_tags'));
    assert.ok(bundle.meta.fallbacksUsed.includes('no_graph_cooccur'));
    assert.ok(bundle.meta.fallbacksUsed.includes('no_canon_profile'));
    assert.ok(bundle.meta.fallbacksUsed.includes('remote_scene_fallback'));
});

test('sampleWindow (sandbox): 冻结 baselineOrder 不锁未来剧情，但仍读取图谱与人物', async () => {
    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            capabilities: { supportsCorpusMeta: true, supportsLoreWindow: true },
            getBindingState: () => ({ activeCorpusId: 'sb', localMode: true, effectiveMaxOrder: 50 }),
            getCorpusMeta: async () => ({
                ok: true,
                corpusName: '沙盒书库',
                aliases: [{ name: '陆川', aliases: ['阿川'] }],
                glossary: [{ term: '档案馆', desc: '旧城机构' }],
                graphData: [{ s: '陆川', r: '搭档', o: '周宁', w: 0.8 }],
            }),
            executeBookTool: async (tool, args) => {
                if (tool === 'lore_get_overview') {
                    return {
                        ok: true,
                        unlockedArcs: [{ arc_id: 'a5', order: 5, title: '早年' }],
                        upcomingArcs: [{ arc_id: 'a20', order: 20, title: '后续剧本' }],
                        characters: ['陆川'],
                    };
                }
                if (tool === 'lore_get_arc_scenes') return { ok: true, scenes: [{ node_id: 's5', order: 5, title: '旧日', characters: ['陆川'] }] };
                if (tool === 'lore_get_character') return { ok: true, name: args.name, canonProfiles: [{ body: '性情沉稳' }], unlockedAppearances: [], futureAppearances: [{ node_id: 's20', order: 20, title: '未来' }] };
                return { ok: true, hits: [] };
            },
        },
    };
    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'sandbox', lorecodexBaselineOrder: 5, lorecodexState: { corpusId: 'sb', canonCursorOrder: 5 } },
        recentContext: { scene: { characters: ['陆川'] } },
    });
    assert.equal(bundle.corpus.cursorOrder, 5);
    assert.equal(bundle.corpus.baselineOrder, 5);
    assert.equal(bundle.futureBucket.onionLockMode, undefined);
    assert.equal(bundle.futureBucket.lookaheadAnchors.length, 0);
    assert.equal(bundle.futureBucket.upcomingScenes.length, 0);
    assert.equal(bundle.futureBucket.futureAppearances.length, 0);
    assert.equal(bundle.futureBucket.futureInvariants.length, 0);
    assert.equal(bundle.castAndWorldBucket.characterPairs[0].source, 'graph');
    assert.equal(bundle.castAndWorldBucket.glossary.length, 1);
});

test('dedupeCrossSource: 归一化 >=24 字去重并保留元数据', () => {
    const dupText = '这是一段长度超过二十四个字符且已经在酒馆主提示词中出现过的原作设定正文内容。';
    const shortText = '短文本不去重。';
    const bundle = {
        pastBucket: {
            recentUnlockedScenes: [{ nodeId: 's1', title: '场景一', excerpt: '这是一段长度超过二十四个字符且已\n经在酒馆主提示词中出现过的原作设定正文内容。' }],
            worldLoreHits: [{ nodeId: 'l1', title: '短词条', excerpt: shortText }],
        },
        futureBucket: {
            upcomingScenes: [{ nodeId: 'f1', title: '未来', directorBrief: dupText }],
        },
        castAndWorldBucket: {
            characters: [{ name: '陆川', summaryBody: dupText }],
        },
        meta: { dedupedChars: 0 },
    };
    dedupeCrossSource(bundle, `前置内容 ${dupText} 后置内容`);
    assert.equal(bundle.pastBucket.recentUnlockedScenes[0].excerpt, '');
    assert.equal(bundle.pastBucket.recentUnlockedScenes[0].dedupedFromPreview, true);
    assert.equal(bundle.pastBucket.recentUnlockedScenes[0].title, '场景一');
    assert.equal(bundle.pastBucket.worldLoreHits[0].excerpt, shortText);
    assert.equal(bundle.futureBucket.upcomingScenes[0].directorBrief, '');
    assert.equal(bundle.castAndWorldBucket.characters[0].summaryBody, '');
    assert.ok(bundle.meta.dedupedChars >= 72);
});

test('askLibrarianGuarded: 楼层冷却、取消保护、不调 prepareOraclePlanning 且剥离 XML', async () => {
    let oracleCalled = false;
    let askCount = 0;
    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            executeBookTool: async () => ({}),
            getBindingState: () => ({ activeCorpusId: 'bookA' }),
            prepareOraclePlanning: () => { oracleCalled = true; },
            askLibrarian: async () => {
                askCount++;
                return { ok: true, text: '核对结果<lorecodex_oracle_orchestration>HIDE</lorecodex_oracle_orchestration>' };
            },
        },
    };
    const state = { lorecodexSubMode: 'semi', lorecodexState: { corpusId: 'bookA', canonCursorOrder: 5, lastLibrarianFloor: 10, lastLibrarianCursor: 5 } };
    const ctx = { chat: new Array(11) }; // gap 1 < 3

    const cooled = await askLibrarianGuarded({ host, ctx, state, queries: ['铜印'] });
    assert.equal(cooled.skipped, true);
    assert.equal(cooled.reason, 'cooldown');
    assert.equal(askCount, 0);

    // manual bypasses cooldown
    const manual = await askLibrarianGuarded({ host, ctx, state, queries: ['铜印'], purpose: 'manual' });
    assert.equal(manual.ok, true);
    assert.equal(manual.result.text, '核对结果');
    assert.equal(oracleCalled, false);
    assert.equal(askCount, 1);

    // aborted signal short-circuits
    const ac = new AbortController();
    ac.abort();
    const ab = await askLibrarianGuarded({ host, ctx, state, queries: ['铜印'], purpose: 'manual', signal: ac.signal });
    assert.equal(ab.skipped, true);
    assert.equal(ab.reason, 'aborted');
    assert.equal(askCount, 1);
});

test('calibrateScale: 春物微日常 vs 斗破高燃 实测断言与 pace 偏置', () => {
    const spCanon = calibrateScale(SPRING_STYLE, 'canon', 'interlude', 'balanced');
    const spSemi = calibrateScale(SPRING_STYLE, 'semi', 'interlude', 'relaxed');
    const spBrisk = calibrateScale(SPRING_STYLE, 'semi', 'interlude', 'brisk');

    assert.equal(spCanon.intensity, 0.05);
    assert.equal(spCanon.isMicro, true);
    assert.ok(spCanon.ratios.major <= 0.16);
    assert.equal(spCanon.crisisChance, 3);
    assert.equal(spSemi.crisisChance, 6);
    assert.ok(spCanon.crisisChance <= 15);
    assert.ok(spCanon.crisisScaleNote.includes('微日常/潜台词'));
    assert.equal(spCanon.suggestedWritingStyle, 'novel');
    assert.equal(spCanon.targetGapTurns, 8);
    assert.equal(spSemi.targetGapTurns, 9); // base 7 + relaxed 2
    assert.equal(spBrisk.targetGapTurns, 5); // base 7 - brisk 2

    const dpInter = calibrateScale(BATTLE_STYLE, 'semi', 'interlude', 'brisk');
    const dpWinCanon = calibrateScale(BATTLE_STYLE, 'canon', 'canon_window', 'balanced');
    const dpWinSemi = calibrateScale(BATTLE_STYLE, 'semi', 'canon_window', 'balanced');
    const dpWinSand = calibrateScale(BATTLE_STYLE, 'sandbox', 'canon_window', 'balanced');

    assert.equal(dpInter.intensity, 0.94);
    assert.equal(dpInter.isMicro, false);
    assert.equal(dpInter.ratios.major, 0.33);
    assert.equal(dpInter.suggestedWritingStyle, 'web');
    assert.ok(dpInter.targetGapTurns >= 2);
    assert.equal(dpWinCanon.crisisChance, 27);
    assert.equal(dpWinSemi.crisisChance, 53);
    assert.equal(dpWinSand.crisisChance, 67);
});

test('detectNarrativePhase: 小写枚举、余波防抖冷却、沙盒与进行中状态', () => {
    const sb = detectNarrativePhase({ subMode: 'sandbox', anchorA: { order: 1 }, anchorB: { order: 2 }, interludeTurns: 10 });
    assert.equal(sb.phase, 'interlude');
    assert.equal(sb.label, '卷间休整');

    const cooldown = detectNarrativePhase({ subMode: 'canon', cursor: 10, anchorA: { order: 10 }, anchorB: { id: 2, order: 11 }, interludeTurns: 1, readiness: 0.9 });
    assert.equal(cooldown.phase, 'interlude');
    assert.equal(cooldown.subTag, 'aftermath');
    assert.equal(cooldown.reason, 'post_a_cooldown');

    const approaching = detectNarrativePhase({ subMode: 'semi', cursor: 12, anchorA: { order: 12 }, anchorB: { id: 15, order: 15 }, interludeTurns: 3, targetGapTurns: 5, readiness: 0.42 });
    assert.equal(approaching.phase, 'approaching');
    assert.equal(approaching.label, '山雨欲来');

    const windowOpen = detectNarrativePhase({
        subMode: 'canon', cursor: 12, anchorA: { order: 12 }, anchorB: { id: 15, order: 15 },
        interludeTurns: 3, readiness: 0.8, unlockCache: { allowedIds: [15] },
    });
    assert.equal(windowOpen.phase, 'canon_window');
    assert.equal(windowOpen.label, '原典窗口');

    const active = detectNarrativePhase({ subMode: 'semi', activeEpisode: { event: { nodeId: 15 } } });
    assert.equal(active.activeKind, 'canon');
    assert.equal(active.locked, true);
});

test('assignSlotMotifs & validateLoreCodexEvent & LORECODEX_INSPIRATION_PROFILES', () => {
    // 4-arg and 5-arg signatures
    const m4 = assignSlotMotifs(5, 'semi', 'interlude', () => 0.1);
    assert.equal(m4.length, 5);
    assert.equal(new Set(m4.map(x => x.code)).size, 5);

    const mSand = assignSlotMotifs(6, 'sandbox', 'interlude', 'free_gap', () => 0.4);
    assert.ok(mSand.every(m => m.code !== 'M2'));

    // Validation rules
    assert.equal(validateLoreCodexEvent({ nodeId: 10 }, { subMode: 'sandbox', allowedNodeIds: [10] }), null);
    assert.equal(validateLoreCodexEvent({ nodeId: 99 }, { subMode: 'canon', allowedNodeIds: [10] }), null);
    assert.equal(validateLoreCodexEvent({ nodeId: 0, danger: true }, { subMode: 'semi', crisisRuleResult: { eligible: false, canon: false } }), null);

    const okCanonDanger = validateLoreCodexEvent(
        { nodeId: 10, danger: true, canonDanger: true, severity: 'ordinary' },
        { subMode: 'canon', allowedNodeIds: new Set([10]), crisisRuleResult: { eligible: false, canon: true } },
    );
    assert.equal(okCanonDanger.severity, 'major');
    assert.equal(okCanonDanger.weight, 20);
    assert.equal(okCanonDanger.canonDanger, true);

    const okNode = validateLoreCodexEvent(
        { nodeId: 10, severity: 'ordinary' },
        { subMode: 'canon', allowedNodeIds: new Set([10]), scaleWeights: { canonNode: 18 } },
    );
    assert.equal(okNode.weight, 18);

    // Flat ctxPack shape (used by lorecodex-mode.js) + single-crisis / allowCrises guards
    assert.equal(validateLoreCodexEvent({ nodeId: 0, danger: true }, { subMode: 'semi', eligible: true, hasDanger: true }), null);
    assert.equal(validateLoreCodexEvent({ nodeId: 0, danger: true }, { subMode: 'semi', eligible: true, allowCrises: false }), null);
    const flatDanger = validateLoreCodexEvent({ nodeId: 0, danger: true, severity: 'ordinary' }, { subMode: 'semi', eligible: true, hasDanger: false });
    assert.equal(flatDanger.severity, 'major');
    assert.equal(flatDanger.weight, 20);

    // 7 inspiration profiles + micro overlay
    assert.equal(Object.keys(LORECODEX_INSPIRATION_PROFILES).length, 7);
    const micro = lorecodexInspirationProfile({ lorecodexSubMode: 'semi', lorecodexState: { phase: 'approaching' } }, true);
    assert.ok(!micro.places.includes('世界运转'));
    assert.ok(!micro.risks.includes('迫近'));
    assert.ok(micro.risks.includes('关系'));
});

test('buildPoolMessages: 严格 9 层防近因劫持顺序 + futureBucket 传入 + 零 XML 污染', () => {
    const bundle = {
        corpus: { name: '北城志', orderLabel: '章节进度', worldPremise: '蒸汽港城', cursorOrder: 12 },
        subMode: 'semi',
        authorStyle: SPRING_STYLE,
        pastBucket: { lastCompletedArc: { arcId: 'a12', order: 12, title: '雨夜库房', summary: '追回半枚铜印' }, recentUnlockedScenes: [] },
        futureBucket: {
            onionLockMode: 'half',
            lookaheadAnchors: [{ arcId: 'a15', order: 15, title: '北城拍卖会', summary: '假账本风波', keyItems: ['暗红封蜡'] }],
            upcomingScenes: [{ nodeId: 's15', arcId: 'a15', arcTitle: '北城拍卖会', order: 15, title: '红蜡封函', summary: '调换名录', directorBrief: '筹备阶段<lorecodex_oracle_orchestration>BAD</lorecodex_oracle_orchestration>' }],
            futureAppearances: [{ name: '陆川', order: 15, title: '红蜡封函' }],
            futureInvariants: ['陆川存活保护'],
            upcomingArcGapHint: { fromOrder: 12, toOrder: 15, orderDistance: 3 },
        },
        castAndWorldBucket: {
            characters: [{ name: '陆川', aliases: ['陆川'], profileSource: 'canon_profile', summaryBody: '沉稳', hasFutureArcs: true }],
            characterPairs: [{ a: '陆川', b: '周宁', weight: 0.8, relation: '亦敌亦友', source: 'graph' }],
            glossary: [],
        },
    };
    const msgs = buildPoolMessages(
        bundle,
        { lorecodexSubMode: 'semi', targetCount: 6, writingStyle: 'novel', lorecodexState: { phase: 'approaching', interludeTurns: 3, canonCursorOrder: 12 } },
        'SCENE_MARKER',
        'HISTORY_MARKER',
        'BRIEF_MARKER',
        'RULES_MARKER',
    );
    assert.equal(msgs.length, 9);
    assert.equal(msgs[2].role, 'user');
    assert.ok(msgs[2].content.startsWith('{"source_rule":'));
    const parsedMat = JSON.parse(msgs[2].content);
    assert.equal(parsedMat.source_rule, LORECODEX_SOURCE_RULE);
    assert.ok(parsedMat.futureBucket.upcomingScenes.length === 1);
    assert.equal(parsedMat.futureBucket.onionLockMode, undefined);
    assert.equal(parsedMat.futureBucket.upcomingScenes[0].forDirectorOnly, undefined);
    assert.equal(parsedMat.futureInvariants, undefined);
    assert.equal(parsedMat.characterCards[0].knowledgeBoundary, undefined);
    assert.equal(msgs[3].content, 'HISTORY_MARKER');
    assert.equal(msgs[4].content, 'SCENE_MARKER');
    assert.equal(msgs[5].content, 'BRIEF_MARKER');
    assert.equal(msgs[6].content, 'RULES_MARKER');
    assert.ok(msgs[7].content.includes('叙事文风'));
    assert.ok(msgs[8].content.includes(lorecodexDirectorReminder()));
    assert.ok(msgs[8].content.includes('"detectedOrder":null,"divergence":""'));

    const allText = msgs.map(m => m.content).join('\n');
    assert.ok(!allText.includes('lorecodex_oracle_orchestration'));
    assert.ok(lorecodexPrompt({ lorecodexSubMode: 'canon', lorecodexState: { phase: 'interlude' } }, 6).includes('执卷织隙者'));
});

test('buildUnlockMessages & verifyUnlockQuotes: 严防幻觉/改写/短引用', () => {
    const msgs = buildUnlockMessages({ candidates: [{ id: 15 }], recentNarrative: '陆川把半枚铜印放在桌上。' });
    assert.equal(msgs.length, 2);
    const verified = verifyUnlockQuotes({
        allowed: [
            { id: 15, quotes: ['半枚铜印放在桌上'] },
            { id: 16, quotes: ['陆川'] }, // too short (<4)
            { id: 17, quotes: ['陆川把整枚铜印收进怀里'] }, // hallucinated/paraphrased
        ],
        blocked: [{ id: 18, reason: 'already_done', quotes: [] }],
    }, '陆川把半枚铜印放在桌上。');

    assert.deepEqual(verified.allowed.map(x => x.id), [15]);
    assert.deepEqual(verified.rejected.map(x => x.id), [16, 17]);
    assert.deepEqual(verified.blocked.map(x => x.id), [18, 16, 17]);
});

test('buildEpisodeInjection: 区分开幕与持续回合、子模式提示与收尾提示', () => {
    const open = buildEpisodeInjection({
        episode: { event: { content: '油纸袋被放在桌上。', core: '引出红蜡线索', nodeId: 0 } },
        subMode: 'canon',
        turns: 0,
    });
    assert.ok(open.includes('[LoreCodex Event — private scene direction]'));
    assert.ok(open.includes('【还原原作】'));
    assert.ok(open.includes('事件间隙原创'));

    const ongoing = buildEpisodeInjection({
        episode: { event: { title: '页背暗针', core: '辨认封蜡', development: '追踪寄件人', closing: '暂存档案库', nodeId: 0 } },
        subMode: 'semi',
        turns: 3,
        due: true,
        endingHint: '请自然收尾 ※CY12345※',
    });
    assert.ok(ongoing.includes('[LoreCodex Event — ongoing]'));
    assert.ok(!ongoing.includes('可选发展'));
    assert.ok(ongoing.includes('可选收束：暂存档案库'));
    assert.ok(ongoing.includes('※CY12345※'));
});

// ============================================================
// End-to-End & Cross-Repo Integration Tests (Phase 4)
// ============================================================
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Director, config, KEY, DEFAULT_SETTINGS_KEY, chatIdentity } from '../engine.js';
import { Diagnostics } from '../diagnostics.js';
import { nativeHeaderReference } from '../headers.js';
import { mountLorecodexUI } from '../lorecodex-ui.js';

test('跨仓契约验证: lorecodex-bridge 直连真实 oracle_bridge.js (lore_get_window + 完整设定 + directorBrief 对象)', async t => {
    const bridgePath = '/home/antigravity/work/lorecodex/extension/st-tree-lore/oracle_bridge.js';
    if (!existsSync(bridgePath)) {
        t.skip('未检测到同级 lorecodex 仓库');
        return;
    }
    const { executeLocalBookTool } = await import(pathToFileURL(bridgePath).href);

    const realPack = {
        id: 'real-chronicle',
        config: {
            name: '北城档案',
            world_premise: '蒸汽港口与古纸档案并存的世界。',
            aliases: [{ name: '陆川', aliases: ['小陆'] }],
            glossary: [{ term: '北城商会', desc: '掌控拍卖与航运' }],
            tone_routing_hints: '重证据 chain 与克制人物戏。',
            spoiler_gate: { order_label: '章节进度', default_max_order: 10 },
        },
        graphData: [{ s: '陆川', r: '暗查', o: '秦婆', w: 0.9 }],
        indexData: {
            arcs: [
                {
                    arc_id: 'arc_10',
                    arc_key: 'ch_10',
                    order: 10,
                    series: '第一卷',
                    title: '雨夜库房',
                    description: '铜印失窃案落幕',
                    characters: ['陆川', '周宁'],
                    tone_tags: ['权谋/悬疑'],
                    key_items: ['半枚铜印'],
                    scenes: [
                        { node_id: 'sc_10_1', order: 10, title: '台阶拾表', summary: '雨后善后', characters: ['陆川', '周宁'] },
                    ],
                },
                {
                    arc_id: 'arc_13',
                    arc_key: 'ch_13',
                    order: 13,
                    series: '第一卷',
                    title: '北城拍卖会',
                    description: '伪造名录与旧账风波即将揭幕',
                    characters: ['陆川', '秦婆', '苏晏'],
                    tone_tags: ['权谋/悬疑'],
                    key_items: ['暗红封蜡', '旧账本'],
                    scenes: [
                        { node_id: 'sc_13_1', order: 13, title: '红蜡封函', summary: '秦婆提前调换拍卖名录', characters: ['秦婆', '苏晏'] },
                    ],
                },
            ],
        },
        textsData: {
            sc_10_1: '雨停之后，陆川在库房石阶下拾起半枚铜印，与周宁沉默对望。',
            sc_13_1: '北城拍卖会前夜，秦婆取出暗红封蜡密函，悄悄调换了三页旧账本名录，苏晏尚未察觉其中陷阱。',
        },
    };
    const realWiki = {
        canon: [
            {
                name: '陆川',
                facts: [
                    { order: 10, section: '原初记忆', node_id: 'sc_10_1', quote: '拾起半枚铜印', text: '在雨夜库房追回半枚铜印，性格沉稳。' },
                    { order: 13, section: '原初记忆', node_id: 'sc_13_1', quote: '揭穿调包计谋', text: '剧透秘闻：在北城拍卖会上当场揭穿秦婆调包计谋。' },
                ],
            },
        ],
        pages: [
            { title: '陆川', order: 13, body: '未来档案：北城拍卖会终盘翻案。' },
        ],
    };

    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            capabilities: {
                supportsStructuredTimeline: true,
                supportsCorpusMeta: true,
                supportsLoreWindow: true,
                supportsStrictSpoilerGate: true,
            },
            getBindingState: () => ({
                enabled: true,
                localMode: true,
                activeCorpusId: 'real-chronicle',
                activeCorpusName: '北城档案',
                effectiveMaxOrder: 10,
                lookaheadSteps: 4,
            }),
            getPlanningMetadata: async () => ({
                corpusName: '北城档案',
                authorStyle: BATTLE_STYLE,
                temporalGate: { orderLabel: '章节进度', lookaheadAnchors: [{ arcId: 'arc_13', order: 13, title: '北城拍卖会', preconditionHint: '需先查明封蜡来源' }] },
            }),
            getCorpusMeta: () => ({
                ok: true,
                corpusId: 'real-chronicle',
                corpusName: '北城档案',
                worldPremise: realPack.config.world_premise,
                aliases: realPack.config.aliases,
                glossary: realPack.config.glossary,
                toneRoutingHints: realPack.config.tone_routing_hints,
                spoilerGate: realPack.config.spoiler_gate,
                graphData: realPack.graphData,
            }),
            executeBookTool: async (toolName, args, opts) => executeLocalBookTool(toolName, args, {
                pack: realPack,
                wiki: realWiki,
                maxOrder: opts?.maxOrder ?? 10,
                lookaheadSteps: opts?.lookaheadSteps ?? 4,
                strictSpoilerGate: opts?.strictSpoilerGate,
            }),
        },
    };

    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'canon', lorecodexState: { corpusId: 'real-chronicle', canonCursorOrder: 10, lookaheadSteps: 4 } },
        recentContext: { scene: { characters: ['陆川'], location: '档案室' }, recentText: '陆川正在整理雨夜库房后的记录。' },
    });

    assert.equal(bundle.ok, true);
    assert.equal(bundle.futureBucket.upcomingScenes.length, 1);
    // Ensure directorBrief object from real oracle_bridge is unpacked cleanly (never "[object Object]")
    const brief = bundle.futureBucket.upcomingScenes[0].directorBrief;
    assert.equal(typeof brief, 'string');
    assert.ok(!brief.includes('[object Object]'));
    assert.ok(brief.includes('暗红封蜡') && brief.includes('调换'));

    // Ensure no strictSpoilerGate censorship strips deep character profiles or future appearances
    const lu = bundle.castAndWorldBucket.characters.find(c => c.name === '陆川');
    assert.ok(lu);
    assert.ok(lu.summaryBody.includes('雨夜库房追回半枚铜印'));
    assert.ok(lu.futureAppearances.some(f => f.order === 13 && f.arcId === 'arc_13'));
    assert.ok(bundle.futureBucket.futureAppearances.some(f => f.order === 13));

    // Verify 9-layer pool message stack carries real future horizon without XML leaks
    const msgs = buildPoolMessages(
        bundle,
        { lorecodexSubMode: 'canon', targetCount: 6, lorecodexState: { phase: 'approaching', interludeTurns: 3, canonCursorOrder: 10 } },
        'SCENE_NOW', 'HISTORY_NOW', '', 'RULES_NOW',
    );
    assert.equal(msgs.length, 9);
    const mat = JSON.parse(msgs[2].content);
    assert.ok(mat.futureBucket.upcomingScenes[0].directorBrief.includes('调换'));
    assert.ok(!msgs.map(m => m.content).join('\n').includes('lorecodex_oracle_orchestration'));
});

test('Director 端到端: canon/semi/sandbox 生成、lorecodexUnlock 逐字拦截、Swipe 反转回滚与连删 3 层 checkpoint 回滚', async () => {
    const prevLC = globalThis.LoreCodexAPI;
    const unlockCalls = [];
    const mockHostLC = {
        apiVersion: 2,
        capabilities: { supportsStructuredTimeline: true, supportsCorpusMeta: true, supportsLoreWindow: true, supportsStrictSpoilerGate: true },
        getBindingState: () => ({ enabled: true, localMode: true, activeCorpusId: 'e2e-book', activeCorpusName: '北城志', effectiveMaxOrder: 10, lookaheadSteps: 4 }),
        listCorpora: async () => [{ id: 'e2e-book', name: '北城志', maxOrderAvailable: 20, defaultMaxOrder: 10, orderLabel: '章节进度' }],
        getPlanningMetadata: async () => ({
            corpusName: '北城志',
            authorStyle: BATTLE_STYLE,
            temporalGate: { orderLabel: '章节进度', lookaheadAnchors: [{ arcId: 'arc_12', order: 12, title: '北城拍卖会', preconditionHint: '需先见到红蜡信封' }] },
        }),
        getCorpusMeta: () => ({
            ok: true, corpusId: 'e2e-book', corpusName: '北城志', worldPremise: '蒸汽港城',
            aliases: [], glossary: [], toneRoutingHints: '', spoilerGate: { order_label: '章节进度' },
            graphData: [{ s: '陆川', r: '搭档', o: '周宁', w: 0.8 }],
        }),
        executeBookTool: async (tool, args) => {
            if (tool === 'lore_get_overview') {
                return {
                    ok: true,
                    unlockedArcs: [{ arc_id: 'arc_10', order: 10, title: '雨夜库房', characters: ['陆川'], tone_tags: ['权谋/悬疑'] }],
                    upcomingArcs: [{ arc_id: 'arc_12', order: 12, title: '北城拍卖会', characters: ['陆川', '秦婆'], key_items: ['红蜡信封'], tone_tags: ['权谋/悬疑'] }],
                    characters: ['陆川', '周宁', '秦婆'],
                };
            }
            if (tool === 'lore_get_window') {
                return {
                    ok: true,
                    scenes: [
                        { node_id: 's10', arc_id: 'arc_10', arc_title: '雨夜库房', order: 10, title: '善后', summary: '收拾台阶', characters: ['陆川'], isFuture: false },
                        { node_id: 's12', arc_id: 'arc_12', arc_title: '北城拍卖会', order: 12, title: '拍卖序幕', summary: '秦婆发出红蜡信封', characters: ['陆川', '秦婆'], directorBrief: { excerpt: '秦婆准备在拍卖会上亮出伪造名录。', forDirectorOnly: true }, isFuture: true },
                    ],
                };
            }
            if (tool === 'lore_get_character') {
                return { ok: true, name: args.name, canonProfiles: [{ body: '沉稳敏锐' }], unlockedAppearances: [], futureAppearances: [] };
            }
            return { ok: true, hits: [] };
        },
    };
    globalThis.LoreCodexAPI = mockHostLC;

    try {
        const longText = (prefix) => prefix + '。'.repeat(2) + '夜色笼罩着旧城的青石街道，远处的钟楼敲响了十一下，档案室里的灯火映着窗玻璃上细密的雨痕，桌上的旧卷宗被风吹动了一页，两人静静整理着案后的物证与记录，彼此交换了一个克制而默契的眼神，决定先把眼前最关键的线索妥善收进铁匣子里等待天明。'.repeat(3);
        const ctx = {
            characterId: 0,
            characters: [{ avatar: 'a.png', description: '蒸汽港城', personality: '沉稳' }],
            chatId: 'E2E-LC',
            chatMetadata: {},
            extensionSettings: {
                [DEFAULT_SETTINGS_KEY]: {
                    setupVersion: 1,
                    headerPreset: nativeHeaderReference('典籍测试预设'),
                    injectionMode: 'system',
                    targetCount: 6,
                    triggerProbability: 100,
                },
            },
            getPresetManager: () => ({
                getCompletionPresetByName: () => ({
                    prompts: [{ identifier: 'style', role: 'system', content: '克制叙事' }],
                }),
            }),
            chat: [
                { is_user: false, mes: '开场白。', gen_finished: 'done' },
                { is_user: true, name: '玩家', mes: '我在档案室翻看旧卷宗。' },
                { is_user: false, mes: longText('桌角确实摆着一封暗红蜡封的旧信封，陆川神色一凛'), gen_finished: 'done' },
            ],
        };

        let poolMessages;
        let requestHandler = async (_ctx, _msgs, _state, _sig, _onProg, kind) => {
            if (kind === 'lorecodexUnlock') {
                unlockCalls.push(kind);
                // Return node 1 with valid verbatim quote, node 2 with hallucinated quote
                return JSON.stringify({
                    allowed: [
                        { id: 1, quotes: ['暗红蜡封的旧信封'] },
                        { id: 2, quotes: ['根本不存在的幻觉引文'] },
                    ],
                    blocked: [],
                });
            }
            poolMessages = _msgs;
            // Pool generation: 1 whitelisted canon node + 5 interlude events
            return JSON.stringify({
                events: [
                    { id: 'c1', title: '拍卖序幕', summary: '北城开拍', content: '信使送到请柬。', core: '进入拍卖会', development: '辨认名录', closing: '暂告段落', type: 'canon', severity: 'major', weight: 18, duration: 2, danger: false, nodeId: 1, arcId: 'arc_12', motif: 'M2' },
                    ...Array.from({ length: 5 }, (_, i) => ({
                        id: `i${i}`, title: `空档${i}`, summary: `日常${i}`, content: `案后闲聊${i}`, core: `核心${i}`, development: '展开', closing: '收尾', type: 'daily', severity: 'ordinary', weight: 10, duration: 2, danger: false, nodeId: 0, arcId: '', motif: 'M3',
                    })),
                ],
                scene: { time: '夜', location: '档案室', characters: ['陆川'], stage: '第一卷' },
            });
        };

        const d = new Director({
            context: () => ctx,
            request: async (...args) => requestHandler(...args),
            inject: () => {},
            persist: () => {},
            log: () => {},
            rng: () => 0,
            makeId: (() => { let i = 0; return () => `id_${++i}`; })(),
            now: () => 100000,
            defer: () => {},
        });

        const s = d.state();
        s.enabled = true;
        s.lorecodexMode = true;
        s.lorecodexSubMode = 'canon';
        s.lorecodexAutoCursor = true;
        d.lorecodex.ensureState(ctx, s);
        s.lorecodexState.corpusId = 'e2e-book';
        s.lorecodexState.canonCursorOrder = 10;
        s.lorecodexState.phase = 'approaching';
        s.lorecodexState.interludeTurns = 6;

        // 1. Canon prepare -> runs lorecodexUnlock, allows verbatim node 1, rejects hallucinated node 2
        const okCanon = await d.lorecodex.prepare({ manual: true, draw: false, avoid: { title: '旧方向', content: '值夜巡逻' } });
        assert.equal(okCanon, true);
        const material = JSON.parse(poolMessages[2].content);
        assert.equal(material.mode.phase, 'canon_window');
        assert.match(poolMessages[5].content, /值夜巡逻/);
        assert.equal(material.slotPlan.length, 6);
        const canonSlots = material.slotPlan.filter(slot => slot.source === 'canon');
        assert.equal(canonSlots.length, 4);
        assert.ok(canonSlots.every(slot => slot.nodeId === 1 && slot.arcId === 'arc_12'));
        assert.ok(material.slotPlan.some(slot => slot.nodeId === 0));
        assert.doesNotMatch(poolMessages[6].content, /典籍母题槽位/);
        assert.equal(unlockCalls.length, 1);
        assert.deepEqual(s.lorecodexState.unlockCache.allowedIds, [1]);
        assert.ok(s.lorecodexState.unlockCache.blockedIds.some(b => b.id === 2 && b.reason === 'invalid_quote'));
        assert.ok(s.eventPool.some(e => e.nodeId === 1 && e.canonRef?.arcId === 'arc_12'));

        // 2. Activate canon episode & test Swipe reversal rollback
        const canonEvt = s.eventPool.find(e => e.nodeId === 1);
        assert.ok(canonEvt);
        const ep = {
            id: 'ep_12',
            event: { ...canonEvt },
            subMode: 'canon',
            phaseAtStart: 'approaching',
            turns: 0,
            baseTurns: 0,
            duration: 2,
            ending: 'fixed',
            endToken: '※CYABCDE※',
            startFloor: ctx.chat.length,
            nextFloor: ctx.chat.length,
            floors: [],
        };
        s.lorecodexEpisode = ep;
        s.lorecodexState.nodeStates.arc_12 = { status: 'active', order: 12, arcId: 'arc_12', title: '拍卖序幕', updatedFloor: ctx.chat.length - 1 };

        // Simulate turn finishing with endToken
        const floorFinish = ctx.chat.length;
        const msgFinish = {
            is_user: false,
            mes: longText('※CYABCDE※拍卖序幕顺利落幕'),
            gen_finished: new Date().toISOString(),
            swipe_id: 0,
            swipes: [longText('※CYABCDE※拍卖序幕顺利落幕'), longText('拍卖序幕还在胶着中，尚未落幕')],
        };
        ctx.chat.push(msgFinish);
        const snapBefore = d.lorecodex.snapshotBeforeTurn(s, floorFinish, 'k_finish');
        d.lorecodex.onFloorProgress(ctx, s, ep, floorFinish, 'k_finish', msgFinish, true);
        s.lorecodexEpisode = null;

        assert.equal(s.lorecodexState.canonCursorOrder, 12);
        assert.equal(s.lorecodexState.nodeStates.arc_12.status, 'done');
        assert.equal(s.lorecodexState.interludeTurns, 0);

        // Swipe reversal rollback via rollbackTurn restores exact state before endToken!
        d.lorecodex.rollbackTurn(ctx, s, snapBefore);
        assert.equal(s.lorecodexState.canonCursorOrder, 10);
        assert.equal(s.lorecodexState.nodeStates.arc_12.status, 'active');
        assert.equal(s.lorecodexState.interludeTurns, 6);

        // Re-apply node completion + 2 interlude turns, then delete all 3 floors and verify floorCheckpoints rollback!
        d.lorecodex.onFloorProgress(ctx, s, ep, floorFinish, 'k_finish', msgFinish, true);
        s.lorecodexEpisode = null;
        assert.equal(s.lorecodexState.canonCursorOrder, 12);

        const f2 = ctx.chat.length;
        ctx.chat.push({ is_user: false, mes: longText('卷间日常第一天'), gen_finished: new Date().toISOString() });
        d.lorecodex.onFloorProgress(ctx, s, null, f2, 'k_gap1', ctx.chat[f2], false);

        const f3 = ctx.chat.length;
        ctx.chat.push({ is_user: false, mes: longText('卷间日常第二天'), gen_finished: new Date().toISOString() });
        d.lorecodex.onFloorProgress(ctx, s, null, f3, 'k_gap2', ctx.chat[f3], false);
        assert.equal(s.lorecodexState.interludeTurns, 2);

        // Delete last 3 floors (back to floorFinish)
        ctx.chat.length = floorFinish;
        d.lorecodex.reconcileAndRollback(ctx, s, 'delete', floorFinish);
        assert.equal(s.lorecodexState.canonCursorOrder, 10);
        assert.equal(s.lorecodexState.nodeStates.arc_12.status, 'active');
        assert.equal(s.lorecodexState.interludeTurns, 6);

        // 3. Sandbox mode skips lorecodexUnlock and enforces all nodeId === 0
        unlockCalls.length = 0;
        d.lorecodex.switchSubMode(ctx, s, 'sandbox');
        const okSand = await d.lorecodex.prepare({ manual: true, draw: false });
        assert.equal(okSand, true);
        assert.equal(unlockCalls.length, 0);
        assert.ok(s.eventPool.every(e => e.nodeId === 0));

        // A complete event in an array can be recovered without authorizing a canon node.
        requestHandler = async () => JSON.stringify([{ title: '封蜡', description: '她把旧信递回。', nodeId: 0, arcId: 'wrong' }]);
        const replacePool = () => d.lorecodex.prepare({ manual: true, replace: true, draw: false });
        assert.equal(await replacePool(), true);
        assert.equal(s.eventPool.length, 1);
        assert.equal(s.eventPool[0].content, '她把旧信递回。');
        assert.equal(s.eventPool[0].arcId, '');
        const savedId = s.eventPool[0].id;
        requestHandler = async () => '{"events":[{"title":"新信","content":"门口有信。"},{"title":"未完';
        assert.equal(await replacePool(), false);
        s.strictPool = true;
        requestHandler = async () => JSON.stringify({ events: [{ title: '新信', content: '门口有信。' }] });
        assert.equal(await replacePool(), false);
        assert.equal(s.eventPool[0].id, savedId);
    } finally {
        if (prevLC === undefined) delete globalThis.LoreCodexAPI;
        else globalThis.LoreCodexAPI = prevLC;
    }
});

test('mountLorecodexUI DOM 契约: 零 data-action、!chat.enabled 下 data-lorecodex-action 可点击、事件刷新与 dispose 解绑', async () => {
    const listeners = new Map();
    const makeClassList = () => {
        const set = new Set();
        return {
            add: (...xs) => xs.forEach(x => set.add(x)),
            remove: (...xs) => xs.forEach(x => set.delete(x)),
            toggle: (x, force) => {
                const on = force === undefined ? !set.has(x) : Boolean(force);
                if (on) set.add(x); else set.delete(x);
                return on;
            },
            contains: x => set.has(x),
        };
    };
    const makeEl = (tag = 'div', attrs = {}) => {
        const el = {
            tagName: tag.toUpperCase(),
            attrs: { ...attrs },
            dataset: {},
            children: [],
            hidden: Object.hasOwn(attrs, 'hidden'),
            disabled: false,
            value: attrs.value ?? '',
            checked: false,
            textContent: '',
            innerHTML: '',
            classList: makeClassList(),
            style: {},
            handlers: new Map(),
            getAttribute(k) { return this.attrs[k] ?? null; },
            setAttribute(k, v) { this.attrs[k] = String(v); },
            removeAttribute(k) { delete this.attrs[k]; },
            hasAttribute(k) { return Object.hasOwn(this.attrs, k); },
            addEventListener(type, fn) {
                if (!this.handlers.has(type)) this.handlers.set(type, []);
                this.handlers.get(type).push(fn);
            },
            removeEventListener(type, fn) {
                const list = this.handlers.get(type) || [];
                this.handlers.set(type, list.filter(x => x !== fn));
            },
            dispatchEvent(ev) {
                const list = this.handlers.get(ev.type) || [];
                for (const fn of list) fn.call(this, ev);
            },
            replaceChildren(...nodes) { this.children = [...nodes]; },
            append(...nodes) { this.children.push(...nodes); },
            querySelector() { return makeEl('div'); },
            querySelectorAll() { return []; },
            closest(sel) {
                const m = sel.match(/^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/);
                if (m && Object.hasOwn(this.attrs, m[1]) && (m[2] === undefined || this.attrs[m[1]] === m[2])) return this;
                return null;
            },
        };
        for (const [k, v] of Object.entries(attrs)) {
            if (k.startsWith('data-')) {
                const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                el.dataset[camel] = v;
            }
        }
        return el;
    };

    const bySelector = new Map();
    const fakeWin = {
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            listeners.set(type, (listeners.get(type) || []).filter(x => x !== fn));
        },
        dispatchEvent(type) {
            for (const fn of [...(listeners.get(type) || [])]) fn({ type });
        },
    };
    const fakeDoc = {
        defaultView: fakeWin,
        createElement: tag => makeEl(tag),
    };
    const syncBtn = makeEl('button', { 'data-lorecodex-action': 'sync' });
    const endBtn = makeEl('button', { 'data-lorecodex-action': 'end' });
    const resyncBtn = makeEl('button', { 'data-lorecodex-action': 'resync-cursor' });
    const clearDivBtn = makeEl('button', { 'data-lorecodex-action': 'clear-divergence' });
    const segments = ['canon', 'semi', 'sandbox'].map(m => makeEl('button', { 'data-lorecodex-submode': m }));

    const getOrCreate = sel => {
        if (!bySelector.has(sel)) {
            if (sel === '[data-lorecodex-action="sync"]') bySelector.set(sel, syncBtn);
            else if (sel === '[data-lorecodex-action="end"]') bySelector.set(sel, endBtn);
            else if (sel === '[data-lorecodex-action="resync-cursor"]') bySelector.set(sel, resyncBtn);
            else if (sel === '[data-lorecodex-action="clear-divergence"]') bySelector.set(sel, clearDivBtn);
            else bySelector.set(sel, makeEl('div'));
        }
        return bySelector.get(sel);
    };

    const host = makeEl('section', { 'data-role': 'lorecodex-settings' });
    host.ownerDocument = fakeDoc;
    host.querySelector = sel => getOrCreate(sel);
    host.querySelectorAll = sel => {
        if (sel === '[data-lorecodex-submode]') return segments;
        if (sel === '[data-lorecodex-action]') return [syncBtn, endBtn, resyncBtn, clearDivBtn];
        if (sel === '[data-action]') return [];
        return [];
    };

    let syncCalls = 0;
    let statusViews = 0;
    const director = {
        busy: false,
        settingsState: () => ({ owner: 'chatA', lorecodexMode: true, lorecodexSubMode: 'semi', lorecodexState: { corpusId: 'bookA', canonCursorOrder: 5, phase: 'interlude', divergenceNotes: [] } }),
        lorecodex: {
            getStatusView: () => {
                statusViews++;
                return { status: 'ready', tier: 2, bookTitle: '北城志', cursorOrder: 5, phase: 'interlude', chapters: [{ order: 5, title: '初章' }], divergenceCount: 0 };
            },
            syncBinding: async () => { syncCalls++; return { ok: true }; },
        },
    };
    const context = () => ({ chatId: 'chatA', chatMetadata: {} });
    const ui = mountLorecodexUI(host, director, context);

    // 1. Rendered HTML must contain zero data-action= and zero forbidden technical jargon
    assert.ok(!host.innerHTML.includes('data-action='));
    assert.ok(host.innerHTML.includes('data-lorecodex-action="sync"'));
    for (const bad of ['LoreCodexAPI', 'maxOrder', 'nodeId:0', 'phase:interlude']) {
        assert.ok(!host.innerHTML.includes(bad), `unexpected jargon leaked: ${bad}`);
    }

    // 2. Even when !chat.enabled, sync button stays clickable and invokes syncBinding
    ui.refresh({ enabled: false }, director.settingsState());
    assert.equal(syncBtn.disabled, false);
    const clickHandlers = host.handlers.get('click') || [];
    for (const h of clickHandlers) await h({ target: syncBtn, preventDefault() {} });
    assert.equal(syncCalls, 1);

    // 3. Window event refreshes status view, and dispose() removes listeners
    const before = statusViews;
    fakeWin.dispatchEvent('lorecodex:binding-changed');
    assert.ok(statusViews > before);
    ui.dispose();
    const afterDispose = statusViews;
    fakeWin.dispatchEvent('lorecodex:binding-changed');
    fakeWin.dispatchEvent('lorecodex:ready');
    assert.equal(statusViews, afterDispose);
});

test('qa-verifier 回归: 字符串型 recentContext 提取人物/未来轨迹、跨大章空档放宽 toOrder 与 9 层栈自完备 scene 结构', async () => {
    const winArgs = [];
    const charCalls = [];
    const host = {
        LoreCodexAPI: {
            apiVersion: 2,
            capabilities: { supportsStructuredTimeline: true, supportsLoreWindow: true, supportsStrictSpoilerGate: true },
            getBindingState: () => ({ activeCorpusId: 'gap-book', localMode: true, effectiveMaxOrder: 10 }),
            executeBookTool: async (tool, args) => {
                if (tool === 'lore_get_overview') {
                    return {
                        ok: true,
                        unlockedArcs: [{ arc_id: 'a10', order: 10, title: '前章', characters: ['陆川'] }],
                        upcomingArcs: [{ arc_id: 'a25', order: 25, title: '远章', description: '风暴远至', characters: ['陆川', '苏晏'] }],
                        characters: ['陆川', '苏晏'],
                    };
                }
                if (tool === 'lore_get_window') {
                    winArgs.push(args);
                    return {
                        ok: true,
                        scenes: [{ node_id: 's25', arc_id: 'a25', arc_title: '远章', order: 25, title: '山雨前夜', summary: '伏笔', directorBrief: { excerpt: '苏晏提前抵达北门。', forDirectorOnly: true }, isFuture: true }],
                    };
                }
                if (tool === 'lore_get_character') {
                    charCalls.push(args.name);
                    return {
                        ok: true,
                        name: args.name,
                        canonProfiles: [{ body: `${args.name}当前沉稳。` }],
                        unlockedAppearances: [{ node_id: 's10', order: 10, title: '前章' }],
                        futureAppearances: [{ node_id: 's25', arc_id: 'a25', arc_title: '远章', order: 25, title: '山雨前夜', summary: '北门重逢' }],
                    };
                }
                return { ok: true, hits: [] };
            },
        },
    };

    const bundle = await sampleWindow({
        host,
        state: { lorecodexSubMode: 'canon', lorecodexState: { corpusId: 'gap-book', canonCursorOrder: 10, lookaheadSteps: 4 } },
        recentContext: '刚才陆川在走廊里低声提起昨夜的雨衣。',
    });

    assert.ok(charCalls.includes('陆川'));
    assert.ok(bundle.castAndWorldBucket.characters.some(c => c.name === '陆川' && c.summaryBody.includes('当前沉稳')));
    assert.ok(bundle.futureBucket.futureAppearances.some(f => f.order === 25 && f.name === '陆川'));
    assert.equal(winArgs.length, 1);
    assert.ok(winArgs[0].toOrder >= 25);
    assert.ok(bundle.futureBucket.upcomingScenes[0].directorBrief.includes('苏晏提前抵达北门'));

    const msgs = buildPoolMessages(
        bundle,
        { lorecodexSubMode: 'canon', targetCount: 6, lorecodexState: { phase: 'interlude', canonCursorOrder: 10 } },
        'S', 'H', 'B', 'R',
    );
    assert.ok(msgs[8].content.includes('"scene":{"time":"","location":"","characters":[],"stage":"","detectedOrder":null,"divergence":""}'));
});

test('实机回归: 真实 Director + LoreCodexMode + mountLorecodexUI 零 mock 联调、自动章节预热与 resyncCursorFromRecent', async () => {
    const prevLC = globalThis.LoreCodexAPI;
    let bindingOrder = 3;
    const overviewCalls = [];
    globalThis.LoreCodexAPI = {
        apiVersion: 2,
        capabilities: { supportsStructuredTimeline: true, supportsCorpusMeta: true, supportsLoreWindow: true, supportsStrictSpoilerGate: true },
        getBindingState: () => ({
            enabled: true,
            localMode: true,
            activeCorpusId: 'oregairu',
            activeCorpusName: '果然我的青春恋爱喜剧搞错了',
            effectiveMaxOrder: bindingOrder,
            lookaheadSteps: 4,
        }),
        listCorpora: async () => [
            { id: 'oregairu', name: '果然我的青春恋爱喜剧搞错了', maxOrderAvailable: 5, defaultMaxOrder: 3, orderLabel: '章节进度' },
        ],
        executeBookTool: async (tool, _args, opts) => {
            if (tool === 'lore_get_overview') {
                overviewCalls.push(opts);
                return {
                    ok: true,
                    corpusName: '果然我的青春恋爱喜剧搞错了',
                    unlockedArcs: [
                        { arc_id: 'a1', order: 1, title: '侍奉部的开端' },
                        { arc_id: 'a2', order: 2, title: '网球场风波' },
                        { arc_id: 'a3', order: 3, title: '午休的屋顶' },
                    ],
                    upcomingArcs: [
                        { arc_id: 'a4', order: 4, title: '合宿前夜' },
                        { arc_id: 'a5', order: 5, title: '林间小屋' },
                    ],
                };
            }
            return { ok: true, hits: [] };
        },
    };

    try {
        const ctx = {
            characterId: 0,
            name2: '雪之下雪乃',
            characters: [{ avatar: 'oregairu.png', name: '雪之下雪乃', data: { character_book: { entries: [{ uid: 1 }] } } }],
            chatId: 'LC-UI-REAL',
            chatMetadata: {},
            extensionSettings: {
                [DEFAULT_SETTINGS_KEY]: {
                    setupVersion: 1,
                    headerPreset: nativeHeaderReference('典籍实机预设'),
                    injectionMode: 'system',
                    targetCount: 6,
                },
            },
            chat: [{ is_user: false, mes: '开场。', gen_finished: 'done' }],
        };

        const d = new Director({
            context: () => ctx,
            request: async () => '{}',
            inject: () => {},
            persist: () => {},
            log: () => {},
            rng: () => 0,
            makeId: (() => { let i = 0; return () => `lc_id_${++i}`; })(),
            now: () => 200000,
            defer: () => {},
        });

        const makeEl = (tag = 'div', attrs = {}) => {
            const el = {
                tagName: tag.toUpperCase(),
                attrs: { ...attrs },
                dataset: {},
                children: [],
                hidden: Object.hasOwn(attrs, 'hidden'),
                disabled: false,
                value: attrs.value ?? '',
                selected: false,
                textContent: '',
                innerHTML: '',
                handlers: new Map(),
                getAttribute(k) { return this.attrs[k] ?? null; },
                setAttribute(k, v) { this.attrs[k] = String(v); },
                addEventListener(type, fn) {
                    if (!this.handlers.has(type)) this.handlers.set(type, []);
                    this.handlers.get(type).push(fn);
                },
                removeEventListener(type, fn) {
                    this.handlers.set(type, (this.handlers.get(type) || []).filter(x => x !== fn));
                },
                replaceChildren(...nodes) { this.children = [...nodes]; },
                append(...nodes) { this.children.push(...nodes); },
                querySelector() { return makeEl('div'); },
                querySelectorAll() { return []; },
                closest(sel) {
                    const m = sel.match(/^\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/);
                    if (m && Object.hasOwn(this.attrs, m[1]) && (m[2] === undefined || this.attrs[m[1]] === m[2])) return this;
                    return null;
                },
            };
            for (const [k, v] of Object.entries(attrs)) {
                if (k.startsWith('data-')) {
                    const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                    el.dataset[camel] = v;
                }
            }
            return el;
        };

        const bookTitleEl = makeEl('strong', { 'data-lorecodex': 'book-title' });
        const anchorStatusEl = makeEl('span', { 'data-lorecodex': 'anchor-status' });
        const phaseNoteEl = makeEl('small', { 'data-lorecodex': 'phase-note', hidden: '' });
        const calibrateStatusEl = makeEl('p', { 'data-lorecodex': 'calibrate-status' });
        const cursorSelectEl = makeEl('select', { 'data-lorecodex-field': 'canonCursor' });
        const baselineOrderSelectEl = makeEl('select', { 'data-lorecodex-field': 'baselineOrder' });
        const baselineModeSelectEl = makeEl('select', { 'data-lorecodex-field': 'baselineMode' });
        const paceSelectEl = makeEl('select', { 'data-lorecodex-field': 'interludePace' });
        const syncBtn = makeEl('button', { 'data-lorecodex-action': 'sync' });
        const endBtn = makeEl('button', { 'data-lorecodex-action': 'end', hidden: '' });
        const resyncBtn = makeEl('button', { 'data-lorecodex-action': 'resync-cursor' });
        const clearDivBtn = makeEl('button', { 'data-lorecodex-action': 'clear-divergence', hidden: '' });
        const segments = ['canon', 'semi', 'sandbox'].map(m => makeEl('button', { 'data-lorecodex-submode': m }));

        const elMap = new Map([
            ['[data-lorecodex="book-title"]', bookTitleEl],
            ['[data-lorecodex="anchor-status"]', anchorStatusEl],
            ['[data-lorecodex="phase-note"]', phaseNoteEl],
            ['[data-lorecodex="calibrate-status"]', calibrateStatusEl],
            ['[data-lorecodex-field="canonCursor"]', cursorSelectEl],
            ['[data-lorecodex-field="baselineOrder"]', baselineOrderSelectEl],
            ['[data-lorecodex-field="baselineMode"]', baselineModeSelectEl],
            ['[data-lorecodex-field="interludePace"]', paceSelectEl],
            ['[data-lorecodex-action="sync"]', syncBtn],
            ['[data-lorecodex-action="end"]', endBtn],
            ['[data-lorecodex-action="resync-cursor"]', resyncBtn],
            ['[data-lorecodex-action="clear-divergence"]', clearDivBtn],
        ]);
        const winListeners = new Map();
        const fakeDoc = {
            defaultView: {
                addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
                removeEventListener(type, fn) { winListeners.set(type, (winListeners.get(type) || []).filter(x => x !== fn)); },
            },
            createElement: tag => makeEl(tag),
            activeElement: null,
        };
        const host = makeEl('section', { 'data-role': 'lorecodex-settings' });
        host.ownerDocument = fakeDoc;
        host.querySelector = sel => elMap.get(sel) || makeEl('div');
        host.querySelectorAll = sel => (sel === '[data-lorecodex-submode]' ? segments : []);

        const ui = mountLorecodexUI(host, d, () => ctx);
        // Single unified card: no duplicate empty-guide or second sync button
        assert.ok(!host.innerHTML.includes('empty-guide'));
        assert.equal((host.innerHTML.match(/data-lorecodex-action="sync"/g) || []).length, 1);

        // Switch into lorecodex via real Director.applyPlay('lorecodex') (zero manual sync clicks)
        d.applyPlay('lorecodex');
        ui.refresh(d.viewState(), d.settingsState());

        // Wait for non-blocking auto-sync & lore_get_overview prewarm to settle
        await new Promise(r => setTimeout(r, 20));
        ui.refresh(d.viewState(), d.settingsState());

        // Assert real getStatusView() top-level contract
        const view = d.lorecodex.getStatusView(ctx, d.viewState());
        assert.equal(view.tier, 2);
        assert.equal(view.status, 'ready');
        assert.equal(view.optedOut, false);
        assert.equal(view.bound, true);
        assert.equal(view.hasEmbeddedWB, true);
        assert.ok(view.anchorLabel.includes('第 3 章'));
        assert.equal(['missing', 'unbound', 'opted_out'].includes(view.status), false);

        // Assert UI rendered real book title (NOT "未检测到外置书库") and prewarmed chapter dropdown
        assert.equal(bookTitleEl.textContent, '《果然我的青春恋爱喜剧搞错了》');
        assert.ok(!bookTitleEl.textContent.includes('未检测到'));
        assert.ok(anchorStatusEl.textContent.includes('第 3 章'));
        assert.equal(endBtn.hidden, true);
        assert.ok(overviewCalls.length >= 1);
        assert.ok(cursorSelectEl.children.some(opt => opt.textContent.includes('第 3 章 · 午休的屋顶')));
        assert.ok(cursorSelectEl.children.some(opt => opt.textContent.includes('第 5 章 · 林间小屋')));

        // Click resync-cursor after binding order updates to 5 -> invokes real resyncCursorFromRecent()
        bindingOrder = 5;
        assert.equal(resyncBtn.disabled, false);
        for (const h of host.handlers.get('click') || []) {
            await h({ target: resyncBtn, preventDefault() {} });
        }
        assert.equal(d.viewState().lorecodexState.canonCursorOrder, 5);
        assert.ok(anchorStatusEl.textContent.includes('第 5 章'));
        assert.ok(calibrateStatusEl.textContent.includes('第 5 章'));

        ui.dispose();
    } finally {
        if (prevLC === undefined) delete globalThis.LoreCodexAPI;
        else globalThis.LoreCodexAPI = prevLC;
    }
});

test('probeLoreCodex 加固: 多窗口/frame 穿透（忽略跨域异常）与 extensionSettings.st_tree_lore 回退', () => {
    const apiV2 = {
        apiVersion: 2,
        executeBookTool: async () => ({ ok: true }),
        getBindingState: () => ({ activeCorpusId: '', activeCorpusName: '' }),
    };
    const crossOriginFrame = {};
    Object.defineProperty(crossOriginFrame, 'LoreCodexAPI', {
        get() { throw new Error('SecurityError: blocked cross-origin frame'); },
    });
    const hostWithParentAndFrames = {
        frames: [crossOriginFrame, { LoreCodexAPI: apiV2 }],
        Luker: {
            getContext: () => ({
                name2: '雪之下雪乃',
                extensionSettings: {
                    st_tree_lore: {
                        corpus: '__none__',
                        charBindings: { '雪之下雪乃': { corpus: 'oregairu' } },
                    },
                },
            }),
        },
    };
    const p1 = probeLoreCodex(hostWithParentAndFrames);
    assert.equal(p1.tier, 'v2');
    assert.equal(p1.ok, true);
    assert.equal(p1.corpusId, 'oregairu');

    const parentHost = {
        LoreCodexAPI: {
            apiVersion: 2,
            executeBookTool: async () => ({ ok: true }),
            getBindingState: () => ({ activeCorpusId: '', activeCorpusName: '' }),
        },
    };
    const childIframe = {
        parent: parentHost,
        Luker: {
            getContext: () => ({
                name2: '比企谷八幡',
                extensionSettings: { st_tree_lore: { corpus: 'spring_story' } },
            }),
        },
    };
    const p2 = probeLoreCodex(childIframe);
    assert.equal(p2.tier, 'v2');
    assert.equal(p2.corpusId, 'spring_story');
});

test('方案 A: LIBRARIAN_TIMEOUT_MS >= 600000、config 默认开启与 buildLibrarianQueries / mergeLibrarianIntoBundle 三态分流', () => {
    assert.ok(LIBRARIAN_TIMEOUT_MS >= 600000, `LIBRARIAN_TIMEOUT_MS should be >= 600000, got ${LIBRARIAN_TIMEOUT_MS}`);
    assert.equal(config({}).lorecodexLibrarian, true);
    assert.equal(config({ lorecodexLibrarian: false }).lorecodexLibrarian, false);
    assert.equal(config({ lorecodexLibrarian: true }).lorecodexLibrarian, true);

    const baseBundle = {
        corpus: { id: 'b1', name: '春物档案', cursorOrder: 5, baselineOrder: 5, worldPremise: '总武高日常' },
        castAndWorldBucket: {
            characters: [{ name: '比企谷八幡' }, { name: '雪之下雪乃' }],
            glossary: [{ term: '侍奉部', desc: '特别活动室' }],
        },
        futureBucket: {
            lookaheadAnchors: [
                { arcId: 'a6', order: 6, title: '林间合宿', keyItems: ['手电筒', '咖喱'] },
                { arcId: 'a7', order: 7, title: '文化祭', keyItems: ['会议录'] },
            ],
        },
    };

    const qCanon = buildLibrarianQueries({ subMode: 'canon', bundle: baseBundle, recentText: '两人在活动室喝红茶。', sceneInfo: { location: '侍奉部活动室' } });
    assert.ok(qCanon.length === 2);
    assert.ok(qCanon[0].includes('比企谷八幡') && qCanon[0].includes('侍奉部活动室'));
    assert.ok(qCanon[1].includes('林间合宿') && qCanon[1].includes('手电筒'));

    const qSand = buildLibrarianQueries({ subMode: 'sandbox', bundle: baseBundle, recentText: '放学后准备买咖啡。', sceneInfo: { location: '走廊' } });
    assert.ok(qSand.length === 2);
    assert.ok(qSand[0].includes('比企谷八幡'));
    assert.ok(!qSand.join('').includes('林间合宿'));
    assert.ok(qSand[1].includes('春物档案') && qSand[1].includes('侍奉部'));

    const dupSnippet = '这是一段长度明显超过二十四个字符且已经在主提示词中出现过的原著片段。';
    const libResp = {
        ok: true,
        result: {
            ok: true,
            cached: true,
            engineUsed: '司书模型检索 (tree-llm)',
            results: [{
                query: qCanon[0],
                guide: '关注角色嘴硬心软的留白。<lorecodex_oracle_orchestration>STRIP</lorecodex_oracle_orchestration>',
                scenes: [
                    { node_id: 'sc_dup', order: 4, isFuture: false, title: '重复幕', text: dupSnippet },
                    { node_id: 'sc_past', order: 5, isFuture: false, title: '红茶午后', timelineTag: '[已发生]', text: '她轻轻把杯沿转了半圈，没有抬头，只说了句水温正好。' },
                    { node_id: 'sc_future', order: 6, isFuture: true, title: '夜半试胆', timelineTag: '[未来]', text: '合宿当晚林道起了薄雾，手电筒光束晃过树梢。' },
                ],
                outlines: [
                    { arc_id: 'a5', order: 5, title: '午后活动室', description: '日常磨合' },
                    { arc_id: 'a6', order: 6, title: '林间合宿', description: '即将启程的合宿' },
                ],
                characters: [{ name: '雪之下雪乃', body: '言辞锋利却格外守诺。' }],
            }],
        },
    };

    const canonBundle = structuredClone(baseBundle);
    mergeLibrarianIntoBundle(canonBundle, libResp, { subMode: 'canon', cursorOrder: 5, mainPromptText: `前文 ${dupSnippet} 后文`, queries: qCanon });
    assert.equal(canonBundle.librarianBucket.used, true);
    assert.equal(canonBundle.librarianBucket.cached, true);
    assert.equal(canonBundle.librarianBucket.pastScenes.length, 1);
    assert.equal(canonBundle.librarianBucket.pastScenes[0].nodeId, 'sc_past');
    assert.equal(canonBundle.librarianBucket.futureScenes.length, 1);
    assert.equal(canonBundle.librarianBucket.futureScenes[0].forDirectorOnly, undefined);
    assert.ok(canonBundle.librarianBucket.futureScenes[0].order > 5);
    assert.ok(!canonBundle.librarianBucket.guide.includes('lorecodex_oracle_orchestration'));
    assert.equal(canonBundle.librarianBucket.outlines.length, 2);

    const sandboxBundle = structuredClone(baseBundle);
    mergeLibrarianIntoBundle(sandboxBundle, libResp, { subMode: 'sandbox', cursorOrder: 5, mainPromptText: '', queries: qSand });
    assert.equal(sandboxBundle.librarianBucket.futureScenes.length, 1, 'sandbox keeps high-relevance librarian future scenes');
    assert.equal(sandboxBundle.librarianBucket.futureScenes[0].forDirectorOnly, undefined);
    assert.equal(sandboxBundle.librarianBucket.outlines.length, 2, 'sandbox keeps all relevant librarian outlines');
});

test('方案 A 端到端: canon/semi/sandbox 三态均真调 askLibrarian、注入第 3 层 librarianEvidence、落诊断日志且开关可关闭', async () => {
    const prevLC = globalThis.LoreCodexAPI;
    const askCalls = [];
    const poolMessagesByCall = [];

    globalThis.LoreCodexAPI = {
        apiVersion: 2,
        capabilities: { supportsStructuredTimeline: true, supportsCorpusMeta: true, supportsLoreWindow: true, supportsStrictSpoilerGate: true },
        getBindingState: () => ({ enabled: true, localMode: true, activeCorpusId: 'book-a', activeCorpusName: '北城志', effectiveMaxOrder: 10, lookaheadSteps: 4 }),
        listCorpora: async () => [{ id: 'book-a', name: '北城志', maxOrderAvailable: 20, defaultMaxOrder: 10, orderLabel: '章节进度' }],
        getCorpusMeta: () => ({
            ok: true, corpusId: 'book-a', corpusName: '北城志', worldPremise: '蒸汽港城',
            aliases: [], glossary: [{ term: '北城商会', desc: '海运与拍卖' }], toneRoutingHints: '', spoilerGate: { order_label: '章节进度' },
            graphData: [{ s: '陆川', r: '搭档', o: '周宁', w: 0.8 }],
        }),
        executeBookTool: async (tool, args) => {
            if (tool === 'lore_get_overview') {
                return {
                    ok: true,
                    corpusName: '北城志',
                    unlockedArcs: [{ arc_id: 'arc_10', order: 10, title: '雨夜库房', characters: ['陆川'], tone_tags: ['权谋/悬疑'] }],
                    upcomingArcs: [{ arc_id: 'arc_12', order: 12, title: '北城拍卖会', characters: ['陆川', '秦婆'], key_items: ['红蜡信封'], tone_tags: ['权谋/悬疑'] }],
                    characters: ['陆川', '周宁'],
                };
            }
            if (tool === 'lore_get_window') {
                return {
                    ok: true,
                    scenes: [
                        { node_id: 's10', arc_id: 'arc_10', arc_title: '雨夜库房', order: 10, title: '台阶拾表', summary: '雨夜善后', characters: ['陆川'], isFuture: false },
                        { node_id: 's12', arc_id: 'arc_12', arc_title: '北城拍卖会', order: 12, title: '拍卖序幕', summary: '红蜡信封', characters: ['陆川', '秦婆'], directorBrief: { excerpt: '拍卖前夜调包名录' }, isFuture: true },
                    ],
                };
            }
            if (tool === 'lore_get_character') {
                return { ok: true, name: args.name, canonProfiles: [{ body: `${args.name}沉稳克制` }], unlockedAppearances: [], futureAppearances: [] };
            }
            return { ok: true, hits: [] };
        },
        askLibrarian: async (opts) => {
            opts?.onProgress?.({ summary: '司书正在翻阅第 10 章…' });
            askCalls.push(opts);
            return {
                ok: true,
                cached: false,
                engineUsed: '司书模型检索 (tree-llm)',
                results: [{
                    query: opts.queries?.[0] || '',
                    guide: '注意陆川说话时的停顿与细节。',
                    scenes: [
                        { node_id: 'lib_p1', arc_id: 'arc_10', arc_title: '雨夜库房', order: 10, isFuture: false, title: '灯下对账', text: '陆川把半枚铜印按在吸墨纸边沿，声音压得很低。' },
                        { node_id: 'lib_f1', arc_id: 'arc_12', arc_title: '北城拍卖会', order: 12, isFuture: true, title: '红蜡暗信', text: '秦婆将红蜡封函藏进账册夹页，只等夜钟敲响。' },
                    ],
                    outlines: [
                        { arc_id: 'arc_10', order: 10, title: '雨夜库房', description: '旧案余波未散' },
                        { arc_id: 'arc_12', order: 12, title: '北城拍卖会', description: '拍卖暗流涌动' },
                    ],
                    characters: [{ name: '陆川', body: '习惯先看门锁再落座。' }],
                }],
            };
        },
    };

    try {
        const ctx = {
            characterId: 0,
            characters: [{ avatar: 'a.png', description: '蒸汽港城', personality: '沉稳' }],
            chatId: 'LC-SCHEME-A',
            chatMetadata: {},
            extensionSettings: {
                [DEFAULT_SETTINGS_KEY]: {
                    setupVersion: 1,
                    headerPreset: nativeHeaderReference('典籍司书预设'),
                    injectionMode: 'system',
                    targetCount: 6,
                    triggerProbability: 100,
                },
            },
            getPresetManager: () => ({
                getCompletionPresetByName: () => ({
                    prompts: [{ identifier: 'style', role: 'system', content: '克制叙事' }],
                }),
            }),
            chat: [
                { is_user: false, mes: '雨夜开场。', gen_finished: 'done' },
                { is_user: true, name: '玩家', mes: '我和陆川在档案室翻看旧账。' },
                { is_user: false, mes: '灯火摇曳，陆川合上泛黄的旧账本，指尖在桌沿轻叩两下。'.repeat(6), gen_finished: 'done' },
            ],
        };
        const diagnostics = new Diagnostics(() => ctx);
        const d = new Director({
            context: () => ctx,
            diagnostics,
            request: async (_c, messages, _s, _sig, _onProg, kind) => {
                if (kind === 'lorecodexUnlock') return JSON.stringify({ allowed: [], blocked: [] });
                poolMessagesByCall.push(messages);
                return JSON.stringify({
                    events: Array.from({ length: 6 }, (_, i) => ({
                        id: `ev${i}`, title: `事件${i}`, summary: `摘要${i}`, content: `内容${i}`,
                        core: `核心${i}`, development: '展开', closing: '收尾',
                        type: 'daily', severity: 'ordinary', weight: 10, duration: 2, danger: false, nodeId: 0, arcId: '', motif: 'M3',
                    })),
                    scene: { time: '夜', location: '档案室', characters: ['陆川'], stage: '第一卷' },
                });
            },
            inject: () => {},
            persist: () => {},
            log: () => {},
            rng: () => 0,
            makeId: (() => { let i = 0; return () => `sa_${++i}`; })(),
            now: () => 300000,
            defer: () => {},
        });

        const s = d.state();
        s.enabled = true;
        s.lorecodexMode = true;
        s.lorecodexLibrarian = true;
        d.lorecodex.ensureState(ctx, s);
        s.lorecodexState.corpusId = 'book-a';
        s.lorecodexState.canonCursorOrder = 10;

        for (const subMode of ['canon', 'semi', 'sandbox']) {
            const beforeAsk = askCalls.length;
            const beforePool = poolMessagesByCall.length;
            if (s.lorecodexSubMode !== subMode) d.lorecodex.switchSubMode(ctx, s, subMode);
            if (subMode === 'sandbox') {
                s.lorecodexBaselineOrder = 10;
                s.lorecodexState.canonCursorOrder = 10;
            }
            const ok = await d.lorecodex.prepare({ manual: true, replace: true, draw: false });
            assert.equal(ok, true, `${subMode} prepare should succeed`);
            assert.equal(askCalls.length, beforeAsk + 1, `${subMode} must invoke askLibrarian`);

            const call = askCalls.at(-1);
            assert.equal(call.currentOrder, 10);
            assert.equal(call.maxOrder, 10);
            assert.equal(call.callerLabel, '初月·典籍');
            assert.equal(call.showUiFeedback, true);
            assert.ok(Array.isArray(call.queries) && call.queries.length > 0);
            assert.ok(Array.isArray(call.recentChatOverride) && call.recentChatOverride.length > 0);

            const msgs = poolMessagesByCall[beforePool];
            assert.ok(msgs.length === 9 || (msgs.length === 10 && msgs[9].content.includes('本次生成事件时顺便识别正文格式')),
                `${subMode} must preserve 9-layer message stack (optional 10th requestReading)`);
            assert.ok(msgs[8].content.includes('【典籍提醒】'), `${subMode} layer 8 must be director reminder`);
            const layer3 = JSON.parse(msgs[2].content);
            assert.ok(layer3.librarianEvidence, `${subMode} must inject librarianEvidence in layer 3`);
            assert.ok(layer3.librarianEvidence.guide.includes('陆川说话时的停顿'));
            assert.ok(layer3.librarianEvidence.pastScenes.some(sc => sc.title === '灯下对账'));
            assert.equal(layer3.librarianEvidence.futureScenes.length, 1, `${subMode} must keep high-relevance futureScenes`);
            assert.equal(layer3.librarianEvidence.futureScenes[0].forDirectorOnly, undefined);
        }

        // Verify diagnostic logs captured both local sampling and librarian retrieval
        const sampleLogs = diagnostics.entries.filter(e => e.stage === '典籍本地采样' && e.status === 'info');
        const libLogs = diagnostics.entries.filter(e => e.stage === '典籍司书检索' && e.status === 'info');
        assert.ok(sampleLogs.length >= 3);
        assert.ok(libLogs.length >= 3);
        assert.ok(libLogs[0].message.includes('命中'));

        // Verify status view exposes completed librarian status and clears liveActivity
        const statusView = d.lorecodex.getStatusView(ctx, s);
        assert.equal(statusView.liveActivity, '');
        assert.ok(statusView.librarianStatus.includes('司书已检索'));

        // Disable toggle -> skips askLibrarian while still sampling and producing pool
        const beforeDisabledAsk = askCalls.length;
        s.lorecodexLibrarian = false;
        const okOff = await d.lorecodex.prepare({ manual: true, replace: true, draw: false });
        assert.equal(okOff, true);
        assert.equal(askCalls.length, beforeDisabledAsk);
        const offLayer3 = JSON.parse(poolMessagesByCall.at(-1)[2].content);
        assert.equal(offLayer3.librarianEvidence, undefined);
    } finally {
        if (prevLC === undefined) delete globalThis.LoreCodexAPI;
        else globalThis.LoreCodexAPI = prevLC;
    }
});

test('方案 A UI: lorecodex-ui 渲染 lorecodexLibrarian 月亮开关并展示实时司书状态且零黑话', () => {
    const makeEl = () => ({
        children: [],
        hidden: false,
        disabled: false,
        value: '',
        textContent: '',
        innerHTML: '',
        addEventListener() {},
        removeEventListener() {},
        setAttribute() {},
        replaceChildren(...n) { this.children = [...n]; },
        append(...n) { this.children.push(...n); },
        querySelector() { return makeEl(); },
        querySelectorAll() { return []; },
    });
    const phaseNoteEl = makeEl();
    const host = makeEl();
    host.ownerDocument = { defaultView: { addEventListener() {}, removeEventListener() {} }, createElement: () => makeEl(), activeElement: null };
    host.querySelector = sel => sel === '[data-lorecodex="phase-note"]' ? phaseNoteEl : makeEl();
    const director = {
        busy: false,
        lorecodex: {
            getStatusView: () => ({
                status: 'ready', tier: 2, bookTitle: '北城志', cursorOrder: 5, phase: 'interlude',
                chapters: [], divergenceCount: 0, liveActivity: '司书正在翻阅第 5 章…', librarianStatus: '司书已检索（命中 2 幕）',
            }),
        },
    };
    const ui = mountLorecodexUI(host, director, () => ({}));
    assert.ok(host.innerHTML.includes('data-setting="lorecodexLibrarian"'));
    assert.ok(host.innerHTML.includes('启用司书深度检索'));
    for (const bad of ['askLibrarian', 'LoreCodexAPI', 'maxOrder', 'nodeId:0']) {
        assert.ok(!host.innerHTML.includes(bad), `unexpected jargon: ${bad}`);
    }
    ui.refresh({ enabled: true, lorecodexMode: true, lorecodexLibrarian: true }, { lorecodexMode: true, lorecodexLibrarian: true });
    assert.ok(phaseNoteEl.textContent.includes('司书正在翻阅第 5 章…'));
    ui.dispose();
});

test('双向协同: scene.detectedOrder 自动进度跟进、scene.divergence 记录与删楼回滚、ChuyueLoreCodexBridge 与 discussionContext', async () => {
    const prevLC = globalThis.LoreCodexAPI;
    const prevBridge = globalThis.ChuyueLoreCodexBridge;
    const prevDispatch = globalThis.dispatchEvent;
    let planEvents = 0;
    globalThis.dispatchEvent = ev => {
        if (ev?.type === 'chuyue:lorecodex-plan-changed') planEvents++;
        return true;
    };

    try {
        globalThis.LoreCodexAPI = {
            apiVersion: 2,
            capabilities: { supportsStructuredTimeline: true, supportsCorpusMeta: true, supportsLoreWindow: true, supportsStrictSpoilerGate: false },
            getBindingState: () => ({
                enabled: true, localMode: true, activeCorpusId: 'bidir-book', activeCorpusName: '双向测试书', effectiveMaxOrder: 2, lookaheadSteps: 4,
            }),
            listCorpora: async () => [{ id: 'bidir-book', name: '双向测试书', maxOrderAvailable: 10, defaultMaxOrder: 2, orderLabel: '章节进度' }],
            getCorpusMeta: () => ({ ok: true, corpusId: 'bidir-book', corpusName: '双向测试书', spoilerGate: { order_label: '章节进度' }, glossary: [], aliases: [], graphData: [] }),
            getPlanningMetadata: async () => ({ corpusName: '双向测试书', temporalGate: { orderLabel: '章节进度', lookaheadAnchors: [] } }),
            executeBookTool: async (tool, args) => {
                if (tool === 'lore_get_overview') {
                    return {
                        ok: true,
                        corpusName: '双向测试书',
                        unlockedArcs: [
                            { arc_id: 'a1', order: 1, title: '雨巷初遇', description: '开篇' },
                            { arc_id: 'a2', order: 2, title: '钟楼密约', description: '约定' },
                        ],
                        upcomingArcs: [
                            { arc_id: 'a5', order: 5, title: '北城拍卖', description: '大转折' },
                            { arc_id: 'a8', order: 8, title: '港湾夜航', description: '远章' },
                        ],
                        characters: ['陆川'],
                    };
                }
                if (tool === 'lore_get_window') {
                    return { ok: true, scenes: [{ node_id: 's5', arc_id: 'a5', arc_title: '北城拍卖', order: 5, title: '拍卖前夜', summary: '暗潮涌动', isFuture: true }] };
                }
                if (tool === 'lore_get_character') {
                    return {
                        ok: true,
                        name: args.name,
                        aliases: ['陆川', '小陆'],
                        canonProfiles: [{ body: '陆川表面冷静克制，实则一直暗中调查当年失火案的真相。' }],
                        wikiPages: [{ order: 8, body: '后期在港湾夜航揭露旧案账本。' }],
                        unlockedAppearances: [{ node_id: 's1', order: 1, title: '雨巷初遇', summary: '初遇' }],
                        futureAppearances: [{ node_id: 's8', order: 8, title: '港湾夜航', summary: '揭秘' }],
                    };
                }
                return { ok: true, hits: [] };
            },
        };

        const chat = [
            { is_user: true, mes: '我们提前把假账本烧了，直接前往北城拍卖会场。' },
            { is_user: false, mes: '火光熄灭后，灰烬落满石阶。陆川沉默片刻，转身陪你走进北城拍卖会的侧门。', swipe_id: 0, extra: {} },
        ];
        const ctx = {
            chatId: 'chat-bidir-1',
            chat,
            chatMetadata: { integrity: 'int-bidir-1' },
            characters: [{ name: '陆川', description: '沉稳', personality: '', scenario: '' }],
            characterId: 0,
            extensionSettings: {
                [DEFAULT_SETTINGS_KEY]: {
                    setupVersion: 1,
                    headerPreset: nativeHeaderReference('双向测试预设'),
                    injectionMode: 'system',
                    targetCount: 6,
                    triggerProbability: 100,
                },
            },
            getPresetManager: () => ({
                getCompletionPresetByName: () => ({
                    prompts: [{ identifier: 'style', role: 'system', content: '克制叙事' }],
                }),
            }),
            saveMetadata() {},
            setExtensionPrompt() {},
        };

        const diagnostics = new Diagnostics(() => ctx);
        let mockReply = {
            events: [{
                id: 'ev1',
                title: '侧门暗号',
                summary: '门房递来半枚铜牌',
                content: '侧门执事认出陆川袖口烟灰，压低声音问起旧账。',
                core: '打探拍卖会内幕',
                development: '执事试探你们真实来意',
                closing: '顺利混入二楼包厢',
                type: 'situation',
                severity: 'ordinary',
                weight: 10,
                duration: 3,
                danger: false,
                nodeId: 0,
                arcId: '',
                motif: 'foreshadow',
            }],
            scene: {
                time: '傍晚',
                location: '北城拍卖会侧门',
                characters: ['陆川'],
                stage: '潜入',
                detectedOrder: 5,
                divergence: '玩家提前烧毁了假账本',
            },
        };

        const d = new Director({
            context: () => ctx,
            request: async () => JSON.stringify(mockReply),
            inject() {},
            persist() {},
            log() {},
            rng: () => 0,
            makeId: (() => { let n = 1; return () => `id_${n++}`; })(),
            defer: () => {},
            diagnostics,
        });
        d.loadedChat = { owner: chatIdentity(ctx), metadata: ctx.chatMetadata };
        d.readMainPrompt = async () => '';

        // Bridge mounted & returns null before lorecodexMode enabled
        assert.equal(globalThis.ChuyueLoreCodexBridge?.apiVersion, 1);
        assert.equal(globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx), null);

        const s = d.state(ctx);
        s.enabled = true;
        s.lorecodexMode = true;
        s.lorecodexSubMode = 'semi';
        s.lorecodexLibrarian = false;
        s.lorecodexAutoCursor = true;
        const st = d.lorecodex.ensureState(ctx, s);
        st.corpusId = 'bidir-book';
        st.corpusName = '双向测试书';
        st.canonCursorOrder = 2;
        st.nodeStates.a1 = { status: 'done', order: 1, arcId: 'a1', title: '雨巷初遇', updatedFloor: 0 };
        st.nodeStates.a2 = { status: 'diverged', order: 2, arcId: 'a2', title: '钟楼密约', updatedFloor: 1, reason: '提前离场' };

        const beforeEvents = planEvents;
        const ok = await d.lorecodex.prepare({ manual: true, replace: true, draw: true });
        assert.equal(ok, true, `prepare failed: ${s.error || 'unknown'}`);

        // 1. Auto cursor advance + divergence logging
        assert.equal(st.canonCursorOrder, 5);
        assert.equal(st.cursorSource, 'auto_advance');
        assert.equal(st.divergenceNotes.length, 1);
        assert.equal(st.divergenceNotes[0].summary, '玩家提前烧毁了假账本');
        assert.ok(st.divergenceScore >= 5);
        assert.ok(diagnostics.entries.some(e => e.stage === '典籍进度跟进'));
        assert.ok(diagnostics.entries.some(e => e.stage === '典籍分支记录'));
        assert.ok(planEvents > beforeEvents, 'must emit chuyue:lorecodex-plan-changed');

        // 2. ChuyueLoreCodexBridge reflects live state + activeEvent
        const plan = globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx);
        assert.equal(plan.active, true);
        assert.equal(plan.chatId, 'chat-bidir-1');
        assert.equal(plan.subMode, 'semi');
        assert.equal(plan.subModeLabel, '半还原');
        assert.equal(plan.cursorOrder, 5);
        assert.equal(plan.activeEvent.title, '侧门暗号');
        assert.equal(plan.activeEvent.stage, 'opening');
        assert.equal(plan.activeEvent.isInterlude, true);
        assert.equal(plan.activeEvent.guidance, '打探拍卖会内幕');
        assert.deepEqual(plan.divergenceNotes, ['玩家提前烧毁了假账本']);
        assert.equal(plan.completedArcs[0].arcId, 'a1');
        assert.equal(plan.divergedArcs[0].arcId, 'a2');

        // Ongoing & closing stages
        s.lorecodexEpisode.turns = 1;
        assert.equal(globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx).activeEvent.stage, 'ongoing');
        assert.equal(globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx).activeEvent.guidance, '执事试探你们真实来意');
        s.lorecodexEpisode.turns = 2;
        assert.equal(globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx).activeEvent.stage, 'closing');
        assert.equal(globalThis.ChuyueLoreCodexBridge.getActivePlan(ctx).activeEvent.guidance, '顺利混入二楼包厢');

        // 3. Upgraded discussionContext includes full un-censored character traits, surrounding chapters & activeEvent
        const discMsg = await d.lorecodex.discussionContext(ctx, s, new AbortController().signal, '');
        assert.equal(discMsg.role, 'system');
        assert.ok(discMsg.content.includes('失火案的真相'));
        assert.ok(discMsg.content.includes('侧门暗号'));
        assert.ok(discMsg.content.includes('玩家提前烧毁了假账本'));
        assert.ok(discMsg.content.includes('surroundingChapters'));
        assert.ok(discMsg.content.includes('北城拍卖'));

        // 4. Dedupe & ignore no-op divergence & reject out-of-range detectedOrder (> maxOrder=10)
        s.lorecodexEpisode = null;
        s.pendingEvent = null;
        mockReply = {
            ...mockReply,
            scene: { ...mockReply.scene, detectedOrder: 99, divergence: '玩家提前烧毁了假账本！' },
        };
        await d.lorecodex.prepare({ manual: true, replace: true, draw: false });
        assert.equal(st.canonCursorOrder, 5, 'must not exceed maxCorpusOrder');
        assert.equal(st.divergenceNotes.length, 1, 'must dedupe normalized duplicate divergence');

        mockReply = { ...mockReply, scene: { ...mockReply.scene, divergence: '无' } };
        await d.lorecodex.prepare({ manual: true, replace: true, draw: false });
        assert.equal(st.divergenceNotes.length, 1, 'must ignore no-op divergence placeholder');

        // 5. Delete-floor rollback restores cursorOrder & drops auto-logged divergence note!
        chat.pop(); // floor 1 deleted -> length is now 1
        d.lorecodex.reconcileAndRollback(ctx, s, 'delete', 1, {});
        assert.equal(st.canonCursorOrder, 2, 'rollback must restore pre-advance cursorOrder');
        assert.equal(st.divergenceNotes.length, 0, 'rollback must remove divergence note from deleted floor');
        assert.equal(st.divergenceScore, 0, 'rollback must restore divergenceScore');

        // 6. Dispose cleans up own bridge reference
        d.dispose();
        assert.equal(globalThis.ChuyueLoreCodexBridge, undefined);
    } finally {
        if (prevDispatch === undefined) delete globalThis.dispatchEvent;
        else globalThis.dispatchEvent = prevDispatch;
        if (prevLC === undefined) delete globalThis.LoreCodexAPI;
        else globalThis.LoreCodexAPI = prevLC;
        if (prevBridge === undefined) delete globalThis.ChuyueLoreCodexBridge;
        else globalThis.ChuyueLoreCodexBridge = prevBridge;
    }
});




test('典籍只为已核实的当前章节安排原典候选，即时与沙盒不推进章节', () => {
    const anchor = { arcId: 'a12', nodeId: 'scene_12', title: '北城拍卖会' };
    const bundle = { futureBucket: { lookaheadAnchors: [anchor] } };
    const generate = (mode, arcId, instant = false) => buildPoolMessages(bundle, {
        targetCount: 6, lorecodexSubMode: mode,
        lorecodexState: { phase: 'canon_window', canonEventsAllowed: [{ nodeId: 1, arcId }] },
    }, null, null, null, null, { instant });
    const slots = messages => JSON.parse(messages[2].content).slotPlan;
    assert.equal(slots(generate('semi', 'a12')).filter(s => s.nodeId === 1).length, 2);
    assert.ok(slots(generate('canon', 'a13')).every(s => s.nodeId === 0));
    assert.ok(slots(generate('sandbox', 'a12')).every(s => s.nodeId === 0));
    const instant = generate('canon', 'a12', true);
    assert.ok(slots(instant).every(s => s.nodeId === 0));
    assert.match(instant[7].content, /一两句/);
    assert.doesNotMatch(instant.map(m => m.content).join(''), /北城拍卖会|detectedOrder|100～200/);
    assert.match(buildEpisodeInjection({ turns: 0, endingHint: '※CYABCDE※' }), /※CYABCDE※/);
});
