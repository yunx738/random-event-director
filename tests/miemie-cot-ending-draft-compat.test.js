import test from 'node:test';
import assert from 'node:assert/strict';
import {
    hasTokenOutsidePre,
    stripTokenOutsidePre,
    peekAndStripDraftEndToken,
    readEnding,
    progressLength,
    recordFloor,
} from '../event-progress.js';
import { cleanNarrativeText, cleanedNarrative, reading } from '../story-text.js';

const TOKEN = '※CY12345※';
const LONG_BODY = '夜雨顺着青石屋檐滑落，茶亭内的烛火在夜风里微微摇晃，众人压低声音核对线索。'.repeat(16);

test('CoT 与 <ending_draft> 块内引用收尾口令时不触发 hasTokenOutsidePre 且不误结案', () => {
    const excludedTags = [
        'pre',
        'story_driver',
        'acg_think',
        'combat_driver',
        'lore_search',
        'parallel_line_drive',
        'ending_draft',
    ];

    for (const tag of excludedTags) {
        const sample = `<${tag}>讨论收束条件：本轮尚未解决，禁止输出 ${TOKEN} 标识。</${tag}>\n<story_scene><locator>青石茶亭</locator>${LONG_BODY}</story_scene>`;
        assert.equal(hasTokenOutsidePre(sample, TOKEN), false, `${tag} 内引用口令不应触发检测`);
        assert.equal(stripTokenOutsidePre(sample, TOKEN), sample, `${tag} 内口令不应被剥离`);
    }

    const nestedDraftReply = [
        `<lore_search>检索节点：暂不触发 ${TOKEN}</lore_search>`,
        `<acg_think>节奏评估：勿写 ${TOKEN}</acg_think>`,
        `<combat_driver>非战斗轮：忽略 ${TOKEN}</combat_driver>`,
        `<story_driver>[审稿理解]: 本段冲突仍在推进，不能输出 ${TOKEN}。</story_driver>`,
        `<story_scene><locator>今夜 · 临安雨巷</locator>${LONG_BODY}<parallel_line_drive>远方支线：不涉 ${TOKEN}</parallel_line_drive><ending_draft>[收尾初稿] 此处仅作铺垫，不可误写 ${TOKEN}。</ending_draft>她收起油纸伞，静静等待回应。</story_scene>`,
    ].join('\n');

    assert.equal(hasTokenOutsidePre(nestedDraftReply, TOKEN), false);

    const message = {
        is_user: false,
        is_system: false,
        gen_finished: 'done',
        swipe_id: 0,
        mes: nestedDraftReply,
        swipes: [nestedDraftReply],
        swipe_info: [{ extra: {} }],
    };
    const track = {
        endToken: TOKEN,
        ending: 'smart',
        duration: 3,
        turns: 0,
        baseTurns: 0,
        startFloor: 1,
        nextFloor: 1,
        floors: [],
    };

    assert.equal(peekAndStripDraftEndToken(message, track), false);
    assert.equal(readEnding(track, message), false);
    const recorded = recordFloor(track, 1, message, 'cycle_1', true);
    assert.deepEqual(recorded, { marker: false, finished: false });
    assert.equal(message.mes, nestedDraftReply);
    assert.equal(message.extra?.chuyueEnd, undefined);
});

test('<story_scene><locator>...</locator>※CY12345※正文...<ending_draft>...</ending_draft> 精准检测并剥离正文开头口令，且清洗彻底排除 ending_draft 与 wlog/npc_log/special_status', () => {
    const raw = [
        `<story_driver>[审稿理解]: 核心谜团已解，本轮应在正文首句输出 ${TOKEN}。</story_driver>`,
        `<story_scene><locator>子时 · 钟楼顶层</locator>${TOKEN}风声骤歇，散落的密信终于拼出完整真相。${LONG_BODY}<ending_draft>[收尾初稿] 删去多余寒暄，保留 ${TOKEN} 已结案后的余韵。[重定收尾] 定格在钟声回荡。</ending_draft>远处的更鼓敲过三声，这一夜的风波终于尘埃落定。</story_scene>`,
        '<wlog>【潜在事件】城南失火｜概率:85%｜锁定:可能</wlog>',
        '<npc_log>沈舟：戒备解除</npc_log>',
        '<special_status>暗流平息</special_status>',
    ].join('\n');

    assert.equal(hasTokenOutsidePre(raw, TOKEN), true);

    const stripped = stripTokenOutsidePre(raw, TOKEN);
    assert.ok(
        stripped.includes('<story_scene><locator>子时 · 钟楼顶层</locator>风声骤歇'),
        '正文紧跟 </locator> 之后的收尾口令应被精准剥离',
    );
    assert.ok(
        stripped.includes(`[审稿理解]: 核心谜团已解，本轮应在正文首句输出 ${TOKEN}。`),
        '<story_driver> 内的讨论文本应保持原样',
    );
    assert.ok(
        stripped.includes(`保留 ${TOKEN} 已结案后的余韵`),
        '<ending_draft> 内的草稿文本应保持原样',
    );

    // 验证本地清洗（cleanNarrativeText / cleanedNarrative）彻底剔除 ending_draft、wlog、npc_log、special_status
    const cleaned = cleanNarrativeText(stripped);
    assert.ok(cleaned.includes('风声骤歇，散落的密信终于拼出完整真相。'));
    assert.ok(cleaned.includes('远处的更鼓敲过三声，这一夜的风波终于尘埃落定。'));
    assert.ok(!cleaned.includes('收尾初稿'), '纯正文不得残留 <ending_draft> 内容');
    assert.ok(!cleaned.includes('重定收尾'), '纯正文不得残留 <ending_draft> 内容');
    assert.ok(!cleaned.includes('潜在事件'), '纯正文不得残留 <wlog> 内容');
    assert.ok(!cleaned.includes('戒备解除'), '纯正文不得残留 <npc_log> 内容');
    assert.ok(!cleaned.includes('暗流平息'), '纯正文不得残留 <special_status> 内容');

    // 验证智能提取 include: ["story_scene"] 模式下同样彻底剥离嵌套在 <story_scene> 内的 <ending_draft>
    const ctx = {
        mainApi: 'openai',
        getPresetManager: () => ({ getSelectedPresetName: () => 'MieMiePreset' }),
        chat: [
            { is_user: false, mes: '开场' },
            { is_user: true, mes: '推开钟楼木门。' },
            { is_user: false, gen_finished: 'done', mes: stripped },
        ],
    };
    const smartPlan = reading(ctx, {
        smartExtract: true,
        textRule: { preset: 'MieMiePreset', mode: 'include', include: ['story_scene'], exclude: [], bilingual: false },
    });
    assert.equal(smartPlan.extractionMode, 'smart');
    const extractedReply = smartPlan.recent.at(-1).text;
    assert.ok(extractedReply.includes('<locator>子时 · 钟楼顶层</locator>风声骤歇'));
    assert.ok(extractedReply.includes('这一夜的风波终于尘埃落定。'));
    assert.ok(!extractedReply.includes('收尾初稿'), 'include: ["story_scene"] 提取结果不得包含嵌套的 <ending_draft>');
    assert.ok(!extractedReply.includes('潜在事件'), 'include: ["story_scene"] 提取结果不得包含 <wlog>');

    // 验证 <ending_draft> 不会虚增 MIN_PROGRESS_LENGTH (500 字门槛)
    const shortStoryWithLongDraft = {
        is_user: false,
        is_system: false,
        gen_finished: 'done',
        mes: `<story_scene><locator>雨巷</locator>她只轻轻点了点头。<ending_draft>${'草稿注水'.repeat(200)}</ending_draft></story_scene><wlog>${'潜在事件'.repeat(100)}</wlog>`,
    };
    assert.ok(progressLength(shortStoryWithLongDraft) < 500, '<ending_draft> 与 <wlog> 不得计入有效推进字数');
    assert.equal(cleanedNarrative(shortStoryWithLongDraft).includes('草稿注水'), false);
});

test('误回声的只读数据库中文/混合标签（记忆回溯等 8 类）在正文清洗、recent_story 提取（含 fullLatest）与 500 字进度门槛中被彻底剥离', async () => {
    const { requestReading, learnReading } = await import('../story-text.js');
    const readonlyDbTags = [
        '记忆回溯',
        '已发生的事件概览',
        '最新数据与记录',
        '备忘录note',
        '已学会的技能',
        '已登场角色',
        '重要角色索引',
        '已出现的重要物品列表',
    ];

    const leakedBlocks = readonlyDbTags
        .map((tag, idx) => `<${tag}>\n# 只读表_${idx}\n| 时间跨度 | 纪要 | 编码索引 |\n|---|---|---|\n| 2011-04-15 | ${'误回声数据库记录'.repeat(30)} | AM-00${idx + 1} |\n</${tag}>`)
        .join('\n');

    const pollutedReply = [
        '<act_block idx="1"><acg_think>内部构思</acg_think><story_driver>[审稿]</story_driver>',
        '<story_scene><locator>玄关</locator>桐乃收起手机，匆匆擦肩而过。<ending_draft>草稿段落</ending_draft></story_scene>',
        '<wlog>世界日志</wlog><status>状态栏</status><affinity>好感度</affinity></act_block>',
        '<act_block idx="6"><selection>1. 叫住她</selection>',
        leakedBlocks,
        '<UpdateVariable>_.set("k", 1)</UpdateVariable></act_block>',
    ].join('\n');

    // 1. cleanNarrativeText 在常规模式与 latest=true 模式下均彻底剔除 8 类只读数据库标签
    const cleanedNormal = cleanNarrativeText(pollutedReply, false);
    const cleanedLatest = cleanNarrativeText(pollutedReply, true);
    for (const tag of readonlyDbTags) {
        assert.equal(cleanedNormal.includes(tag), false, `cleanNarrativeText(false) 不得残留 <${tag}>`);
        assert.equal(cleanedLatest.includes(tag), false, `cleanNarrativeText(true) 不得残留 <${tag}>`);
    }
    assert.equal(cleanedNormal.includes('误回声数据库记录'), false);
    assert.equal(cleanedNormal.includes('AM-001'), false);
    assert.equal(cleanedLatest.includes('误回声数据库记录'), false);
    assert.ok(cleanedNormal.includes('桐乃收起手机，匆匆擦肩而过。'));
    // latest=true 保留合法 <status>，但绝不保留 <记忆回溯> 等只读数据库回声块
    assert.ok(cleanedLatest.includes('<status>状态栏</status>'));

    // 2. 误回声的大量纪要表绝不会虚增 MIN_PROGRESS_LENGTH = 500
    const pollutedMessage = {
        is_user: false,
        is_system: false,
        gen_finished: 'done',
        mes: pollutedReply,
    };
    assert.ok(progressLength(pollutedMessage) < 500, '误输出的 <记忆回溯> 等只读表不得计入 500 字推进门槛');

    // 3. reading 在 local、smart(include/exclude) 与 fullLatest=true 下均不会让 <记忆回溯> 污染 recent_story
    const ctx = {
        mainApi: 'openai',
        getPresetManager: () => ({ getSelectedPresetName: () => 'MieMiePreset' }),
        chat: [
            { is_user: false, mes: '开场' },
            { is_user: true, mes: '低头回短信撞上京介。' },
            { is_user: false, gen_finished: 'done', mes: pollutedReply },
        ],
    };

    const localPlan = reading(ctx, { smartExtract: false }, false, false);
    assert.equal(localPlan.recent.at(-1).text.includes('误回声数据库记录'), false);

    const fullLatestPlan = reading(ctx, { smartExtract: false }, false, true);
    assert.equal(fullLatestPlan.recent.at(-1).text.includes('误回声数据库记录'), false);

    const smartExcludePlan = reading(ctx, {
        smartExtract: true,
        textRule: {
            preset: 'MieMiePreset',
            mode: 'exclude',
            include: [],
            exclude: ['记忆回溯', '备忘录note'],
            bilingual: false,
        },
    });
    assert.equal(smartExcludePlan.extractionMode, 'smart');
    assert.equal(smartExcludePlan.recent.at(-1).text.includes('误回声数据库记录'), false);

    // 4. learnReading 拒绝把 <记忆回溯> 或 <备忘录note> 误学习为正文 include 容器
    const learnState = { smartExtract: true };
    const learnPlan = reading(ctx, learnState, true);
    const learnMessages = [];
    requestReading(learnMessages, learnPlan);
    learnReading(learnMessages, {
        extraction: { mode: 'include', include: ['记忆回溯'], exclude: [], bilingual: false },
    }, learnState);
    assert.equal(learnState.textRule, undefined, '只读数据库回声标签不得被误学习为正文 include 容器');
});
