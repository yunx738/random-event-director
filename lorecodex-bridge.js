// Cross-plugin read-only adapter for LoreCodex v2 / v1.
// Zero DOM, zero UI, zero LLM business rules.

const TOOL_TIMEOUT_MS = 2500;
export const LIBRARIAN_TIMEOUT_MS = 600000;
const DEDUPE_MIN_LEN = 24;
const MAX_ACTIVE_CHARS = 4;
const MAX_FUTURE_ANCHORS = 5;
const MAX_UPCOMING_SCENES = 12;
const MAX_REMOTE_SCENE_FALLBACKS = 2;
const LIBRARIAN_COOLDOWN_FLOORS = 3;

const v1Registered = new WeakSet();
const v1Caches = new WeakMap();

const safeObj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
const safeArr = v => Array.isArray(v) ? v : [];
const safeStr = v => (typeof v === 'string' ? v.trim() : '');
const numOrNull = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};
const normalizeText = s => String(s || '').replace(/\s+/g, '');

function stripOracleTags(text) {
    return String(text || '')
        .replace(/<lorecodex_oracle_orchestration[\s\S]*?<\/lorecodex_oracle_orchestration>/gi, '')
        .replace(/<\/?lorecodex_oracle_orchestration[^>]*>/gi, '')
        .trim();
}

function candidateHosts(host = globalThis) {
    const out = [];
    const seen = new Set();
    const push = h => {
        if (!h || typeof h !== 'object' || seen.has(h)) return;
        seen.add(h);
        out.push(h);
    };
    push(host);
    push(globalThis);
    try { if (typeof window !== 'undefined') push(window); } catch {}
    for (let i = 0; i < out.length; i++) {
        const w = out[i];
        try { if (w?.window) push(w.window); } catch {}
        try { if (w?.parent) push(w.parent); } catch {}
        try { if (w?.top) push(w.top); } catch {}
        try {
            const frames = w?.frames;
            const len = Number(frames?.length);
            if (Number.isInteger(len) && len > 0 && len <= 64) {
                for (let j = 0; j < len; j++) {
                    try { push(frames[j]); } catch {}
                }
            }
        } catch {}
    }
    return out;
}

function readHostContext(host) {
    try {
        const st = host?.Luker ?? host?.SillyTavern;
        if (typeof st?.getContext === 'function') return safeObj(st.getContext());
    } catch {}
    return {};
}

function isLoreArcCompat(arc) {
    if (!arc || typeof arc !== 'object') return false;
    if (arc.isLore === true) return true;
    const key = safeStr(arc.arc_key || arc.arcKey).toLowerCase();
    if (key.startsWith('lore_')) return true;
    const cat = safeStr(arc.category);
    if (/设定|档案|世界书|glossary|worldbook/i.test(cat)) return true;
    return false;
}

function classifyToneFallback(title = '', summary = '') {
    const hay = `${title} ${summary}`;
    const tags = [];
    if (/战|斗|杀|击|伤|险|危机|追兵|突围|决战|死|血|袭/.test(hay)) tags.push('战斗/危机');
    if (/谋|查|谜|秘|案|骗|疑|证|账|密|偷|潜|暗|探/.test(hay)) tags.push('权谋/悬疑');
    if (/笑|暖|饭|茶|逛|节|玩|聚|家|礼|日常|聊|约|课/.test(hay)) tags.push('温情/日常');
    if (/设定|历史|传说|规则|地理|宗门|制度|体系/.test(hay)) tags.push('设定/档案');
    return tags.length ? tags : ['叙事/剧情'];
}

function withTimeout(promise, ms, signal, label = 'timeout') {
    if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        return Promise.reject(err);
    }
    let timer = null;
    let onAbort = null;
    const guard = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(label);
            err.name = 'TimeoutError';
            reject(err);
        }, ms);
        if (signal) {
            onAbort = () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
    return Promise.race([Promise.resolve(promise), guard]).finally(() => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort) {
            try { signal.removeEventListener('abort', onAbort); } catch {}
        }
    });
}

async function safeCall(fn, ms = TOOL_TIMEOUT_MS, signal = null) {
    try {
        return await withTimeout(fn(), ms, signal, 'lorecodex_tool_timeout');
    } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        return null;
    }
}

export function probeLoreCodex(host = globalThis) {
    const hosts = candidateHosts(host);
    let api = null;
    let v1 = null;
    let ctx = {};
    for (const h of hosts) {
        try {
            if (!api && h?.LoreCodexAPI && Number(h.LoreCodexAPI.apiVersion) >= 2 && typeof h.LoreCodexAPI.executeBookTool === 'function') {
                api = h.LoreCodexAPI;
            }
        } catch {}
        try {
            if (!v1 && h?.LoreCodex && Number(h.LoreCodex.apiVersion) === 1 && typeof h.LoreCodex.registerProcessor === 'function') {
                v1 = h.LoreCodex;
            }
        } catch {}
        if (!ctx.extensionSettings) {
            const read = readHostContext(h);
            if (Object.keys(read).length) ctx = read;
        }
    }

    const stTreeSettings = safeObj(ctx?.extensionSettings?.st_tree_lore);
    const charName = safeStr(ctx?.name2 || ctx?.characters?.[ctx?.characterId]?.name);
    const charBinding = charName ? stTreeSettings.charBindings?.[charName] : null;
    const charBoundCorpus = safeStr(typeof charBinding === 'string' ? charBinding : charBinding?.corpus);
    const configuredCorpus = charBoundCorpus || safeStr(stTreeSettings.corpus);
    if (configuredCorpus === '__none__') {
        return {
            tier: 'opted_out',
            ok: false,
            api,
            v1,
            binding: null,
            corpusId: '',
            corpusName: '',
            capabilities: safeObj(api?.capabilities),
            reason: '已在书库插件中停用绑定，请先选择或绑定一部典籍书库。',
        };
    }

    if (api) {
        let binding = null;
        try {
            binding = typeof api.getBindingState === 'function' ? safeObj(api.getBindingState()) : null;
        } catch {
            binding = null;
        }
        const rawActiveCorpusId = safeStr(binding?.activeCorpusId);
        if (rawActiveCorpusId === '__none__') {
            return {
                tier: 'opted_out',
                ok: false,
                api,
                v1,
                binding,
                corpusId: '',
                corpusName: '',
                capabilities: safeObj(api.capabilities),
                reason: '已在书库插件中停用绑定，请先选择或绑定一部典籍书库。',
            };
        }
        const activeCorpusId = rawActiveCorpusId || configuredCorpus;
        const rawCaps = safeObj(api.capabilities);
        const capabilities = {
            ...rawCaps,
            supportsStructuredTimeline: Boolean(rawCaps.supportsStructuredTimeline),
            supportsCorpusMeta: Boolean(rawCaps.supportsCorpusMeta || typeof api.getCorpusMeta === 'function'),
            supportsLoreWindow: Boolean(rawCaps.supportsLoreWindow),
            supportsStrictSpoilerGate: Boolean(rawCaps.supportsStrictSpoilerGate),
            supportsAskLibrarian: typeof api.askLibrarian === 'function',
        };
        return {
            tier: 'v2',
            ok: true,
            api,
            v1,
            binding,
            corpusId: activeCorpusId,
            corpusName: safeStr(binding?.activeCorpusName || activeCorpusId),
            capabilities,
            reason: activeCorpusId ? '' : '尚未绑定典籍书库，请在下方选择或前往书库插件导入。',
        };
    }

    if (v1) {
        return {
            tier: 'v1',
            ok: true,
            api: null,
            v1,
            binding: null,
            corpusId: configuredCorpus && configuredCorpus !== '__none__' ? configuredCorpus : '',
            corpusName: '',
            capabilities: {
                passiveOnly: true,
                supportsStructuredTimeline: false,
                supportsCorpusMeta: false,
                supportsLoreWindow: false,
                supportsStrictSpoilerGate: false,
                supportsAskLibrarian: false,
            },
            reason: '检测到原版 LoreCodex v1，仅支持只读被动上下文降级模式，无前瞻脉络与文风校准。',
        };
    }

    return {
        tier: 'none',
        ok: false,
        api: null,
        v1: null,
        binding: null,
        corpusId: '',
        corpusName: '',
        capabilities: {},
        reason: '未检测到外置典籍书库插件，可继续使用其他四种模式或安装后再启用典籍。',
    };
}

export function installV1PassiveCache(host = globalThis) {
    const probe = probeLoreCodex(host);
    if (probe.tier !== 'v1' || !probe.v1 || typeof probe.v1.registerProcessor !== 'function') {
        return { installed: false, cache: null };
    }
    const v1 = probe.v1;
    let cache = v1Caches.get(v1);
    if (!cache) {
        cache = { scenes: [], characters: [], updatedAt: 0 };
        v1Caches.set(v1, cache);
    }
    if (!v1Registered.has(v1)) {
        try {
            v1.registerProcessor({
                id: 'red-lorecodex-cache',
                priority: 50,
                process(payload) {
                    const p = safeObj(payload);
                    const scenes = safeArr(p.scenes).slice(0, 12).map(sc => {
                        const s = safeObj(sc);
                        return {
                            nodeId: safeStr(s.node_id || s.nodeId),
                            arcId: safeStr(s.arc_id || s.arcId),
                            arcTitle: safeStr(s.arc_title || s.arcTitle),
                            order: numOrNull(s.order),
                            title: safeStr(s.title),
                            summary: safeStr(s.summary).slice(0, 180),
                            characters: safeArr(s.characters).map(safeStr).filter(Boolean),
                            excerpt: stripOracleTags(s.excerpt || s.text || '').slice(0, 320),
                        };
                    });
                    const characters = safeArr(p.characters).slice(0, 8).map(c => {
                        if (typeof c === 'string') return { name: c.trim(), summaryBody: '' };
                        const o = safeObj(c);
                        return {
                            name: safeStr(o.name),
                            summaryBody: stripOracleTags(o.body || o.summary || '').slice(0, 360),
                        };
                    }).filter(c => c.name);
                    if (scenes.length || characters.length) {
                        cache.scenes = scenes;
                        cache.characters = characters;
                        cache.updatedAt = Date.now();
                    }
                    return payload;
                },
            });
            v1Registered.add(v1);
        } catch {
            return { installed: false, cache };
        }
    }
    return { installed: true, cache };
}

export async function listAvailableCorpora(host = globalThis) {
    const probe = probeLoreCodex(host);
    if (probe.tier !== 'v2' || typeof probe.api?.listCorpora !== 'function') return [];
    const list = await safeCall(() => probe.api.listCorpora(), TOOL_TIMEOUT_MS);
    return safeArr(list)
        .map(item => {
            const c = safeObj(item);
            const id = safeStr(c.id || c.corpusId);
            if (!id || id === '__none__') return null;
            return {
                id,
                name: safeStr(c.name || id),
                description: safeStr(c.description).slice(0, 200),
                maxOrderAvailable: numOrNull(c.maxOrderAvailable ?? c.stats?.max_order),
                defaultMaxOrder: numOrNull(c.defaultMaxOrder ?? c.spoiler_gate?.default_max_order),
                orderLabel: safeStr(c.orderLabel || c.spoiler_gate?.order_label) || '章节进度',
            };
        })
        .filter(Boolean);
}

export function dedupeCrossSource(bundle, mainPromptText = '') {
    if (!bundle || typeof bundle !== 'object') return bundle;
    const hay = normalizeText(mainPromptText);
    if (hay.length < DEDUPE_MIN_LEN) return bundle;
    let dedupedChars = Number(bundle.meta?.dedupedChars) || 0;

    const stripIfDup = (obj, field) => {
        if (!obj || typeof obj[field] !== 'string') return;
        const norm = normalizeText(obj[field]);
        if (norm.length >= DEDUPE_MIN_LEN && hay.includes(norm)) {
            dedupedChars += norm.length;
            obj[field] = '';
            obj.dedupedFromPreview = true;
        }
    };

    for (const sc of safeArr(bundle.pastBucket?.recentUnlockedScenes)) {
        stripIfDup(sc, 'excerpt');
    }
    for (const hit of safeArr(bundle.pastBucket?.worldLoreHits)) {
        stripIfDup(hit, 'excerpt');
    }
    for (const sc of safeArr(bundle.futureBucket?.upcomingScenes)) {
        stripIfDup(sc, 'directorBrief');
    }
    const visitedChars = new Set();
    for (const group of [bundle.castAndWorldBucket?.characters, bundle.castBucket?.characters]) {
        for (const ch of safeArr(group)) {
            if (!ch || visitedChars.has(ch)) continue;
            visitedChars.add(ch);
            stripIfDup(ch, 'summaryBody');
        }
    }

    bundle.meta ??= { sampledMs: 0, cacheHit: false, fallbacksUsed: [], dedupedChars: 0 };
    bundle.meta.dedupedChars = dedupedChars;
    return bundle;
}

function emptyBundle({ tier = 'none', subMode = 'semi', reason = '', fallbacksUsed = [], t0 = Date.now() } = {}) {
    const emptyCast = { characters: [], characterPairs: [] };
    return {
        tier,
        ok: false,
        reason,
        subMode,
        corpus: {
            id: '',
            name: '',
            orderLabel: '章节进度',
            worldPremise: '',
            toneRoutingHints: '',
            cursorOrder: null,
            baselineOrder: null,
            lookaheadSteps: 0,
            maxCorpusOrder: null,
        },
        authorStyle: null,
        temporalGate: null,
        chapters: [],
        pastBucket: {
            lastCompletedArc: null,
            recentUnlockedScenes: [],
            worldLoreHits: [],
        },
        futureBucket: {
            onionLockMode: subMode === 'canon' ? 'full' : subMode === 'semi' ? 'half' : 'off',
            lookaheadAnchors: [],
            upcomingScenes: [],
            futureAppearances: [],
            futureInvariants: [],
            upcomingArcGapHint: { fromOrder: null, toOrder: null, orderDistance: null },
        },
        castAndWorldBucket: {
            characters: emptyCast.characters,
            characterPairs: emptyCast.characterPairs,
            aliases: [],
            glossary: [],
            worldPremise: '',
            toneRoutingHints: '',
        },
        castBucket: emptyCast,
        meta: {
            sampledMs: Math.max(0, Date.now() - t0),
            cacheHit: false,
            fallbacksUsed,
            dedupedChars: 0,
        },
    };
}

function extractActiveCharacters(recentContext, overviewChars, recentText) {
    const chosen = [];
    const seen = new Set();
    const push = name => {
        const n = safeStr(name);
        if (!n || seen.has(n) || chosen.length >= MAX_ACTIVE_CHARS) return;
        seen.add(n);
        chosen.push(n);
    };
    const scene = safeObj(recentContext?.scene);
    for (const c of safeArr(scene.characters)) push(c);
    for (const c of safeArr(recentContext?.characters)) push(c);
    if (chosen.length < MAX_ACTIVE_CHARS && recentText) {
        for (const c of safeArr(overviewChars)) {
            const name = safeStr(c);
            if (name && name.length >= 2 && recentText.includes(name)) push(name);
            if (chosen.length >= MAX_ACTIVE_CHARS) break;
        }
    }
    return chosen;
}

function extractAnchorKeywords(recentContext, state) {
    const out = [];
    const seen = new Set();
    const push = raw => {
        const w = safeStr(raw).replace(/[，。！？、；：（）()\[\]【】]/g, '');
        if (!w || w.length < 2 || w.length > 12 || seen.has(w)) return;
        seen.add(w);
        out.push(w);
    };
    const scene = safeObj(recentContext?.scene);
    push(scene.location);
    push(scene.stage);
    for (const kw of safeArr(recentContext?.keywords)) push(kw);
    const notes = safeArr(state?.lorecodexState?.divergenceNotes).slice(-3);
    for (const n of notes) {
        const words = safeStr(n?.summary).split(/[\s，。、；：]/).filter(x => x.length >= 2 && x.length <= 8);
        if (words[0]) push(words[0]);
    }
    return out.slice(0, 4);
}

function computeCoOccurrencePairs(scenes) {
    const counts = new Map();
    for (const sc of safeArr(scenes)) {
        const cast = [...new Set(safeArr(sc?.characters).map(safeStr).filter(Boolean))].sort();
        for (let i = 0; i < cast.length; i++) {
            for (let j = i + 1; j < cast.length; j++) {
                const key = `${cast[i]}||${cast[j]}`;
                counts.set(key, (counts.get(key) || 0) + 1);
            }
        }
    }
    const maxCount = Math.max(1, ...counts.values());
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([key, c]) => {
            const [a, b] = key.split('||');
            return { a, b, weight: Number((c / maxCount).toFixed(2)), relation: '同场交集', source: 'co_occurrence' };
        });
}

function normalizeGraphPairs(graphData) {
    return safeArr(graphData)
        .map(edge => {
            const e = safeObj(edge);
            const a = safeStr(e.s ?? e.a ?? e.source ?? e.from);
            const b = safeStr(e.o ?? e.b ?? e.target ?? e.to);
            if (!a || !b || a === b) return null;
            return {
                a,
                b,
                weight: Number.isFinite(Number(e.w ?? e.weight)) ? Number(e.w ?? e.weight) : 0.6,
                relation: safeStr(e.r ?? e.relation ?? e.type) || '相关',
                source: 'graph',
            };
        })
        .filter(Boolean)
        .sort((x, y) => y.weight - x.weight)
        .slice(0, 16);
}

function normalizeAuthorStyle(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const metrics = safeObj(raw.metrics);
    const antiOocTaboos = safeArr(raw.antiOocTaboos ?? raw.anti_ooc_taboos).map(safeStr).filter(Boolean).slice(0, 12);
    const exemplars = safeArr(raw.exemplars).slice(0, 2).map(ex => {
        const e = safeObj(ex);
        return {
            nodeId: safeStr(e.nodeId || e.node_id),
            order: numOrNull(e.order),
            title: safeStr(e.title),
            excerpt: stripOracleTags(e.excerpt || e.text || '').slice(0, 220),
        };
    }).filter(e => e.excerpt);
    const couplingMode = safeStr(raw.couplingMode || raw.coupling_mode)
        || (metrics.isSubtextInteriorityCoupled ? 'micro_subtext_interiority' : 'grounded_narrative');
    return {
        couplingMode,
        metrics,
        eventScaleAndCarrier: safeStr(raw.eventScaleAndCarrier || raw.event_scale_and_carrier),
        intermediateOutlineStrategy: safeStr(raw.intermediateOutlineStrategy || raw.intermediate_outline_strategy),
        subtextAndWindowPaper: safeStr(raw.subtextAndWindowPaper || raw.subtext_and_window_paper),
        proseDigestText: stripOracleTags(raw.proseDigestText || '').slice(0, 600),
        antiOocTaboos,
        exemplars,
    };
}

function buildCompactBrief(scene) {
    const db = scene?.directorBrief;
    const rawBrief = (db && typeof db === 'object') ? safeStr(db.excerpt) : safeStr(db);
    const raw = stripOracleTags(rawBrief || scene?.excerpt || '');
    if (raw) return raw.slice(0, 360);
    return safeStr(scene?.summary).slice(0, 220);
}

export function extractOverviewChapters(overviewRaw) {
    const overview = safeObj(overviewRaw);
    const allArcs = [
        ...safeArr(overview.unlockedArcs),
        ...safeArr(overview.upcomingArcs),
    ];
    const loreArcs = safeArr(overview.loreArcs).length
        ? safeArr(overview.loreArcs)
        : allArcs.filter(isLoreArcCompat);
    const storyArcs = allArcs
        .filter(a => a && !isLoreArcCompat(a))
        .sort((a, b) => (numOrNull(a.order) ?? -1) - (numOrNull(b.order) ?? -1));
    const chapters = storyArcs.map(a => ({
        order: numOrNull(a.order),
        title: safeStr(a.title || a.arc_id),
        arcId: safeStr(a.arc_id),
    }));
    const maxCorpusOrder = chapters.reduce(
        (acc, ch) => (ch.order !== null && (acc === null || ch.order > acc) ? ch.order : acc),
        null,
    );
    return { allArcs, loreArcs, storyArcs, chapters, maxCorpusOrder };
}

export async function sampleWindow({
    host = globalThis,
    ctx = null,
    state = null,
    recentContext = null,
    mainPromptText = '',
    signal = null,
} = {}) {
    const t0 = Date.now();
    const st = safeObj(state?.lorecodexState);
    const subMode = ['canon', 'semi', 'sandbox'].includes(state?.lorecodexSubMode) ? state.lorecodexSubMode : 'semi';
    const isSandbox = subMode === 'sandbox';
    const probe = probeLoreCodex(host);

    if (probe.tier === 'none' || probe.tier === 'opted_out') {
        return emptyBundle({ tier: probe.tier, subMode, reason: probe.reason, fallbacksUsed: [probe.tier], t0 });
    }

    if (probe.tier === 'v1') {
        const { cache } = installV1PassiveCache(host);
        const scenes = safeArr(cache?.scenes);
        const chars = safeArr(cache?.characters).map(c => ({
            name: c.name,
            aliases: [c.name],
            profileSource: 'appearances_fallback',
            summaryBody: c.summaryBody,
            unlockedAppearances: [],
            futureAppearances: [],
            hasFutureArcs: false,
        }));
        const castShared = { characters: chars, characterPairs: computeCoOccurrencePairs(scenes) };
        const bundle = {
            ...emptyBundle({ tier: 'v1', subMode, reason: probe.reason, fallbacksUsed: ['v1_passive_cache'], t0 }),
            ok: true,
            corpus: {
                id: probe.corpusId,
                name: probe.corpusName || probe.corpusId,
                orderLabel: safeStr(st.orderLabel) || '章节进度',
                worldPremise: '',
                toneRoutingHints: '',
                cursorOrder: numOrNull(st.canonCursorOrder),
                baselineOrder: isSandbox ? numOrNull(state?.lorecodexBaselineOrder ?? st.canonCursorOrder) : null,
                lookaheadSteps: 0,
                maxCorpusOrder: null,
            },
            pastBucket: {
                lastCompletedArc: null,
                recentUnlockedScenes: scenes.map(s => ({ ...s, nodeStatus: 'untracked' })),
                worldLoreHits: [],
            },
            castAndWorldBucket: { ...castShared, aliases: [], glossary: [], worldPremise: '', toneRoutingHints: '' },
            castBucket: castShared,
            meta: { sampledMs: Math.max(0, Date.now() - t0), cacheHit: false, fallbacksUsed: ['v1_passive_cache'], dedupedChars: 0 },
        };
        return dedupeCrossSource(bundle, mainPromptText);
    }

    // Tier 2 (v2)
    const api = probe.api;
    const fallbacksUsed = [];
    const corpusId = safeStr(st.corpusId || probe.corpusId);
    if (!corpusId) {
        return emptyBundle({ tier: 'v2', subMode, reason: probe.reason || '请先绑定典籍书库。', fallbacksUsed: ['no_active_corpus'], t0 });
    }

    const cursorOrder = isSandbox
        ? numOrNull(state?.lorecodexBaselineOrder ?? st.canonCursorOrder ?? probe.binding?.effectiveMaxOrder)
        : numOrNull(st.canonCursorOrder ?? probe.binding?.effectiveMaxOrder);
    const M = cursorOrder;
    const defaultLookahead = subMode === 'canon' ? 4 : subMode === 'semi' ? 5 : 0;
    const lookaheadSteps = isSandbox ? 0 : Math.max(defaultLookahead, numOrNull(st.lookaheadSteps) || 0);
    const fromOrder = M !== null ? Math.max(0, M - 2) : 0;
    const toOrder = (M !== null && !isSandbox) ? M + lookaheadSteps : null;
    const baseOpts = { corpusId, maxOrder: M, lookaheadSteps, ctx };
    const strictOpts = { ...baseOpts, strictSpoilerGate: true };

    // Step 1: parallel metadata + overview + optional getCorpusMeta
    const [planMetaRaw, overviewRaw, corpusMetaRaw] = await Promise.all([
        typeof api.getPlanningMetadata === 'function'
            ? safeCall(() => api.getPlanningMetadata({ corpusId, currentOrder: M, maxOrder: M, lookaheadSteps, ctx }), TOOL_TIMEOUT_MS, signal)
            : null,
        safeCall(() => api.executeBookTool('lore_get_overview', {}, baseOpts), TOOL_TIMEOUT_MS, signal),
        typeof api.getCorpusMeta === 'function'
            ? safeCall(() => api.getCorpusMeta({ corpusId }), TOOL_TIMEOUT_MS, signal)
            : null,
    ]);
    if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
    }

    const planMeta = safeObj(planMetaRaw);
    const overview = safeObj(overviewRaw);
    const corpusMeta = safeObj(corpusMetaRaw);
    const orderLabel = safeStr(corpusMeta.spoilerGate?.order_label || planMeta.temporalGate?.orderLabel || st.orderLabel) || '章节进度';
    const corpusName = safeStr(corpusMeta.corpusName || planMeta.corpusName || overview.corpusName || st.corpusName || probe.corpusName || corpusId);
    const worldPremise = safeStr(corpusMeta.worldPremise || planMeta.worldPremise);
    const toneRoutingHints = safeStr(corpusMeta.toneRoutingHints || planMeta.toneRoutingHints);

    const { loreArcs, storyArcs, chapters, maxCorpusOrder } = extractOverviewChapters(overview);

    // Check tone_tags fallback
    const hasToneTags = storyArcs.some(a => safeArr(a.tone_tags).length > 0);
    if (!hasToneTags && storyArcs.length) {
        fallbacksUsed.push('no_tone_tags');
    }

    // Partition past / future arcs
    const pastArcs = storyArcs.filter(a => {
        const ord = numOrNull(a.order);
        return M === null ? true : (ord !== null && ord <= M);
    });
    const allFutureArcs = (isSandbox || M === null)
        ? []
        : storyArcs.filter(a => {
            const ord = numOrNull(a.order);
            return ord !== null && ord > M;
        });
    const windowFutureArcs = allFutureArcs.filter(a => {
        const ord = numOrNull(a.order);
        return ord !== null && ord <= M + lookaheadSteps;
    });
    // Even if there is a wide order gap (e.g., A=10, B=25), always keep nearest 3-5 upcoming arcs visible to the director!
    const selectedFutureArcs = isSandbox
        ? []
        : (windowFutureArcs.length ? windowFutureArcs : allFutureArcs).slice(0, MAX_FUTURE_ANCHORS);

    // Step 2: pull window via lore_get_window (preferred) or concurrent lore_get_arc_scenes fallback
    const maxSelectedFutureOrder = selectedFutureArcs.reduce(
        (acc, a) => {
            const ord = numOrNull(a?.order);
            return ord !== null && (acc === null || ord > acc) ? ord : acc;
        },
        null,
    );
    const windowToOrder = (toOrder !== null && maxSelectedFutureOrder !== null && maxSelectedFutureOrder > toOrder)
        ? maxSelectedFutureOrder
        : toOrder;
    let windowScenes = [];
    let usedLoreWindow = false;
    if (!isSandbox && probe.capabilities.supportsLoreWindow) {
        const winRaw = await safeCall(
            () => api.executeBookTool(
                'lore_get_window',
                { fromOrder, toOrder: windowToOrder, includeScenes: true, includeFutureExcerpts: true, maxExcerptChars: 360 },
                strictOpts,
            ),
            TOOL_TIMEOUT_MS,
            signal,
        );
        const win = safeObj(winRaw);
        if (win.ok) {
            usedLoreWindow = true;
            const collected = [];
            for (const sc of safeArr(win.scenes)) collected.push(sc);
            if (!collected.length) {
                for (const arc of safeArr(win.arcs)) {
                    for (const sc of safeArr(arc?.scenes)) {
                        collected.push({ ...sc, arc_id: sc.arc_id || arc.arc_id, arc_title: sc.arc_title || arc.title });
                    }
                }
            }
            windowScenes = collected;
        }
    }

    const recentNarrative = typeof recentContext === 'string'
        ? recentContext.trim()
        : safeStr(recentContext?.recentText || recentContext?.text || '');
    const activeChars = extractActiveCharacters(recentContext, overview.characters, recentNarrative);
    const anchorKeywords = extractAnchorKeywords(recentContext, state);
    const anchorQuery = anchorKeywords.join(' ');
    const loreQuery = safeStr(recentContext?.scene?.location || '');

    const targetPastArcs = pastArcs.slice(-2);
    const fallbackArcTargets = usedLoreWindow
        ? []
        : [...targetPastArcs, ...selectedFutureArcs].filter((arc, idx, arr) =>
            arc?.arc_id && arr.findIndex(x => x?.arc_id === arc.arc_id) === idx
        ).slice(0, 6);

    const [arcScenesResList, charResList, grepPastRaw, grepLoreRaw] = await Promise.all([
        Promise.all(fallbackArcTargets.map(a =>
            safeCall(() => api.executeBookTool('lore_get_arc_scenes', { arc_id: a.arc_id }, strictOpts), TOOL_TIMEOUT_MS, signal)
                .then(res => ({ arc: a, res: safeObj(res) }))
        )),
        Promise.all(activeChars.map(name =>
            safeCall(() => api.executeBookTool('lore_get_character', { name }, strictOpts), TOOL_TIMEOUT_MS, signal)
                .then(res => ({ name, res: safeObj(res) }))
        )),
        anchorQuery
            ? safeCall(() => api.executeBookTool('lore_grep', { query: anchorQuery, limit: 12 }, strictOpts), TOOL_TIMEOUT_MS, signal)
            : null,
        (loreQuery && loreQuery !== anchorQuery)
            ? safeCall(() => api.executeBookTool('lore_grep', { query: loreQuery, limit: 8 }, strictOpts), TOOL_TIMEOUT_MS, signal)
            : null,
    ]);
    if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
    }

    if (!usedLoreWindow) {
        for (const { arc, res } of arcScenesResList) {
            if (!res.ok) continue;
            for (const sc of safeArr(res.scenes)) {
                windowScenes.push({
                    ...sc,
                    arc_id: safeStr(sc.arc_id || res.arc_id || arc.arc_id),
                    arc_title: safeStr(sc.arc_title || res.title || arc.title),
                    key_items: safeArr(sc.key_items).length ? safeArr(sc.key_items) : safeArr(arc.key_items),
                    tone_tags: safeArr(sc.tone_tags).length ? safeArr(sc.tone_tags) : safeArr(arc.tone_tags),
                });
            }
        }
    }

    // Separate past/current vs future scenes cleanly
    const nodeStates = safeObj(st.nodeStates);
    const pastScenesRaw = [];
    const futureScenesRaw = [];
    for (const sc of windowScenes) {
        if (!sc || typeof sc !== 'object') continue;
        const ord = numOrNull(sc.order);
        const isFuture = sc.isFuture === true || (M !== null && ord !== null && ord > M);
        if (isFuture) {
            if (!isSandbox) futureScenesRaw.push(sc);
        } else {
            pastScenesRaw.push(sc);
        }
    }

    // Process grep hits + remote scene fallback (#4)
    const grepPastHits = safeArr(safeObj(grepPastRaw).hits);
    const grepLoreHits = safeArr(safeObj(grepLoreRaw).hits);
    const isLocalMode = Boolean(probe.binding?.localMode);
    let remoteReadCount = 0;
    const remoteReadCandidates = [];
    if (!isLocalMode) {
        for (const h of grepPastHits) {
            const ord = numOrNull(h?.order);
            const isFuture = h?.isFuture === true || (M !== null && ord !== null && ord > M);
            const excerpt = stripOracleTags(h?.excerpt || '');
            if (!isFuture && h?.node_id && excerpt.length < 16 && remoteReadCount < MAX_REMOTE_SCENE_FALLBACKS) {
                remoteReadCandidates.push(h);
                remoteReadCount++;
            }
        }
    }
    const remoteProseMap = new Map();
    if (remoteReadCandidates.length) {
        fallbacksUsed.push('remote_scene_fallback');
        const reads = await Promise.all(remoteReadCandidates.map(h =>
            safeCall(() => api.executeBookTool('lore_read_scene', { node_id: h.node_id, maxChars: 1800 }, strictOpts), TOOL_TIMEOUT_MS, signal)
                .then(r => ({ nodeId: safeStr(h.node_id), res: safeObj(r) }))
        ));
        for (const { nodeId, res } of reads) {
            if (res.ok && !res.blocked && safeStr(res.prose)) {
                remoteProseMap.set(nodeId, stripOracleTags(res.prose).slice(0, 600));
            }
        }
    }

    // Build pastBucket
    const lastArcObj = st.lastCanonArcId
        ? storyArcs.find(a => safeStr(a.arc_id) === safeStr(st.lastCanonArcId)) || pastArcs.at(-1)
        : pastArcs.at(-1);
    const lastCompletedArc = lastArcObj ? {
        arcId: safeStr(lastArcObj.arc_id),
        order: numOrNull(lastArcObj.order),
        title: safeStr(lastArcObj.title || lastArcObj.arc_id),
        summary: safeStr(lastArcObj.description).slice(0, 180),
    } : null;

    const sceneStatus = sc => {
        const arcId = safeStr(sc.arc_id);
        const nid = safeStr(sc.node_id);
        return safeStr(nodeStates[`node:${nid}`]?.status || nodeStates[arcId]?.status) || 'untracked';
    };

    const recentUnlockedScenes = pastScenesRaw.slice(-10).map(sc => {
        const nid = safeStr(sc.node_id);
        const title = safeStr(sc.title || nid);
        const summary = safeStr(sc.summary).slice(0, 180);
        const tags = safeArr(sc.tone_tags).length ? safeArr(sc.tone_tags) : classifyToneFallback(title, summary);
        const grepMatch = grepPastHits.find(h => safeStr(h?.node_id) === nid);
        const excerpt = remoteProseMap.get(nid) || stripOracleTags(grepMatch?.excerpt || '').slice(0, 320);
        return {
            nodeId: nid,
            arcId: safeStr(sc.arc_id),
            arcTitle: safeStr(sc.arc_title),
            order: numOrNull(sc.order),
            title,
            summary,
            characters: safeArr(sc.characters).map(safeStr).filter(Boolean),
            toneTags: tags,
            nodeStatus: sceneStatus(sc),
            excerpt,
        };
    });

    const worldLoreHits = [
        ...grepLoreHits.filter(Boolean).slice(0, 6).map(h => {
            const ord = numOrNull(h?.order);
            const isFuture = h?.isFuture === true || (M !== null && ord !== null && ord > M);
            if (isFuture) return null; // Never leak future hits into pastBucket.worldLoreHits!
            return {
                nodeId: safeStr(h.node_id),
                arcTitle: safeStr(h.arc_title),
                title: safeStr(h.title),
                excerpt: stripOracleTags(h.excerpt || '').slice(0, 260),
            };
        }).filter(Boolean),
        ...loreArcs.slice(0, 4).map(a => ({
            nodeId: safeStr(a.arc_id),
            arcTitle: safeStr(a.title || a.arc_id),
            title: safeStr(a.title || a.arc_id),
            excerpt: safeStr(a.description).slice(0, 220),
        })),
    ].slice(0, 8);

    // Process characters with strict past vs future cognitive isolation!
    const futureAppearancesHorizon = [];
    const characters = [];
    let anyMissingProfile = false;
    for (const { name, res } of charResList) {
        if (!res.ok) continue;
        const charName = safeStr(res.name || name);
        const aliases = [...new Set([charName, ...safeArr(res.aliases).map(safeStr).filter(Boolean)])];
        const unlockedApps = safeArr(res.unlockedAppearances)
            .filter(ap => {
                const ord = numOrNull(ap?.order);
                return ap && ap.isFuture !== true && !(M !== null && ord !== null && ord > M);
            })
            .slice(0, 8)
            .map(ap => ({
                nodeId: safeStr(ap.node_id),
                order: numOrNull(ap.order),
                title: safeStr(ap.title),
                summary: safeStr(ap.summary).slice(0, 120),
            }));

        // Future appearances: NEVER mix into character's current summaryBody; expose separately for the director!
        const rawFutureApps = safeArr(res.futureAppearances).filter(ap => ap && typeof ap === 'object');
        const charFutureApps = isSandbox ? [] : rawFutureApps.slice(0, 8).map(ap => ({
            name: charName,
            nodeId: safeStr(ap.node_id),
            arcId: safeStr(ap.arc_id),
            arcTitle: safeStr(ap.arc_title),
            order: numOrNull(ap.order),
            title: safeStr(ap.title),
            summary: safeStr(ap.summary).slice(0, 140),
        }));
        for (const fa of charFutureApps) {
            futureAppearancesHorizon.push(fa);
        }

        // Current cognition body: strip future wikiPages; if backend lacked strictSpoilerGate, annotate & filter safely
        const canonProfs = safeArr(res.canonProfiles);
        const safeWikiPages = safeArr(res.wikiPages).filter(pg => {
            const ord = numOrNull(pg?.order);
            return pg && pg.isFuture !== true && !(M !== null && ord !== null && ord > M);
        });
        let profileSource = 'canon_profile';
        let summaryBody = '';
        if (canonProfs.length) {
            summaryBody = stripOracleTags(canonProfs.map(p => safeStr(p?.body)).filter(Boolean).join('\n')).slice(0, 600);
        } else if (safeWikiPages.length) {
            profileSource = 'wiki_page';
            summaryBody = stripOracleTags(safeWikiPages.map(p => safeStr(p?.body)).filter(Boolean).join('\n')).slice(0, 600);
            anyMissingProfile = true;
        } else {
            profileSource = 'appearances_fallback';
            anyMissingProfile = true;
            const appText = unlockedApps.slice(0, 6)
                .map(a => `${a.order !== null ? `[${orderLabel} ${a.order}] ` : ''}${a.title}${a.summary ? '：' + a.summary : ''}`)
                .join('；');
            summaryBody = appText.slice(0, 600);
        }

        characters.push({
            name: charName,
            aliases,
            profileSource,
            summaryBody,
            unlockedAppearances: unlockedApps,
            futureAppearances: charFutureApps,
            hasFutureArcs: charFutureApps.length > 0 || safeArr(res.hiddenFutureNotes).length > 0,
            hiddenFutureNotes: isSandbox ? [] : safeArr(res.hiddenFutureNotes).map(safeStr).filter(Boolean).slice(0, 4),
        });
    }
    if (anyMissingProfile) fallbacksUsed.push('no_canon_profile');

    // Graph / co-occurrence fallback (#2)
    let characterPairs = normalizeGraphPairs(corpusMeta.graphData);
    if (!characterPairs.length) {
        characterPairs = computeCoOccurrencePairs([...pastScenesRaw, ...(isSandbox ? [] : futureScenesRaw.slice(0, 4))]);
        fallbacksUsed.push('no_graph_cooccur');
    }

    // Build futureBucket — rich director-facing horizon for canon & semi!
    const gate = safeObj(planMeta.temporalGate);
    const gateAnchors = safeArr(gate.lookaheadAnchors);
    const lookaheadAnchors = isSandbox ? [] : selectedFutureArcs.map(arc => {
        const ord = numOrNull(arc.order);
        const gateMatch = gateAnchors.find(g => safeStr(g?.arcId) === safeStr(arc.arc_id));
        const desc = safeStr(arc.description);
        const keyItems = safeArr(arc.key_items).map(safeStr).filter(Boolean);
        const chars = safeArr(arc.characters).map(safeStr).filter(Boolean);
        const tags = safeArr(arc.tone_tags).length ? safeArr(arc.tone_tags) : classifyToneFallback(arc.title, desc);
        return {
            arcId: safeStr(arc.arc_id),
            nodeId: safeStr(gateMatch?.nodeId || arc.arc_id),
            order: ord,
            title: safeStr(arc.title || arc.arc_id),
            summary: desc.slice(0, 220),
            characters: chars.slice(0, 8),
            keyItems: keyItems.slice(0, 8),
            toneTags: tags,
            preconditionHint: safeStr(gateMatch?.preconditionHint || desc).slice(0, 180),
            allowedVisibility: subMode === 'canon' ? 'foreshadow_only' : 'precondition_check',
        };
    });

    const upcomingScenes = isSandbox ? [] : futureScenesRaw.slice(0, MAX_UPCOMING_SCENES).map(sc => {
        const title = safeStr(sc.title || sc.node_id);
        const summary = safeStr(sc.summary).slice(0, 220);
        return {
            nodeId: safeStr(sc.node_id),
            arcId: safeStr(sc.arc_id),
            arcTitle: safeStr(sc.arc_title),
            order: numOrNull(sc.order),
            title,
            summary,
            characters: safeArr(sc.characters).map(safeStr).filter(Boolean).slice(0, 8),
            keyItems: safeArr(sc.key_items).map(safeStr).filter(Boolean).slice(0, 6),
            toneTags: safeArr(sc.tone_tags).length ? safeArr(sc.tone_tags) : classifyToneFallback(title, summary),
            directorBrief: buildCompactBrief(sc),
            forDirectorOnly: true,
        };
    });

    const futureInvariants = [];
    if (!isSandbox) {
        for (const ch of characters) {
            if (ch.hasFutureArcs) {
                futureInvariants.push(`存活与后续交集保护：${ch.name} 在后续篇章仍有出场，当前空档请保持其存活及合理动机延续，且勿让其提前知晓未来事件。`);
            }
        }
        const keyItemsSet = new Set();
        for (const a of lookaheadAnchors) {
            for (const item of a.keyItems) keyItemsSet.add(item);
        }
        if (keyItemsSet.size) {
            futureInvariants.push(`后续关键物件提示：${[...keyItemsSet].slice(0, 8).join('、')}（可铺垫流转风声，勿提前损毁或提前兑现高潮）。`);
        }
        const futureOnlyChars = new Set();
        const presentNames = new Set(characters.map(c => c.name));
        for (const a of lookaheadAnchors) {
            for (const cname of a.characters) {
                if (!presentNames.has(cname)) futureOnlyChars.add(cname);
            }
        }
        if (futureOnlyChars.size && subMode === 'canon') {
            futureInvariants.push(`未正式登场边界参考：${[...futureOnlyChars].slice(0, 8).join('、')}（如需铺垫请仅以传闻/筹备出现，勿提前抢跑主线）。`);
        }
    }

    const firstFutureOrd = lookaheadAnchors[0]?.order ?? null;
    const lastPastOrd = lastCompletedArc?.order ?? M;
    const upcomingArcGapHint = {
        fromOrder: lastPastOrd,
        toOrder: firstFutureOrd,
        orderDistance: (lastPastOrd !== null && firstFutureOrd !== null) ? Math.max(0, firstFutureOrd - lastPastOrd) : null,
    };

    const castShared = { characters, characterPairs };
    const bundle = {
        tier: 'v2',
        ok: true,
        reason: '',
        subMode,
        corpus: {
            id: corpusId,
            name: corpusName,
            orderLabel,
            worldPremise,
            toneRoutingHints,
            cursorOrder: M,
            baselineOrder: isSandbox ? M : numOrNull(state?.lorecodexBaselineOrder),
            lookaheadSteps,
            maxCorpusOrder,
        },
        authorStyle: normalizeAuthorStyle(planMeta.authorStyle),
        temporalGate: Object.keys(gate).length ? gate : null,
        chapters,
        pastBucket: {
            lastCompletedArc,
            recentUnlockedScenes,
            worldLoreHits,
        },
        futureBucket: {
            onionLockMode: subMode === 'canon' ? 'full' : subMode === 'semi' ? 'half' : 'off',
            lookaheadAnchors,
            upcomingScenes,
            futureAppearances: futureAppearancesHorizon.slice(0, 16),
            futureInvariants,
            upcomingArcGapHint,
        },
        castAndWorldBucket: {
            characters,
            characterPairs,
            aliases: safeArr(corpusMeta.aliases).slice(0, 40),
            glossary: safeArr(corpusMeta.glossary).slice(0, 24),
            worldPremise,
            toneRoutingHints,
        },
        castBucket: castShared,
        meta: {
            sampledMs: Math.max(0, Date.now() - t0),
            cacheHit: false,
            fallbacksUsed: [...new Set(fallbacksUsed)],
            dedupedChars: 0,
        },
    };

    return dedupeCrossSource(bundle, mainPromptText);
}

export function buildLibrarianQueries({
    subMode = 'semi',
    bundle = null,
    recentText = '',
    sceneInfo = null,
} = {}) {
    const mode = ['canon', 'semi', 'sandbox'].includes(subMode) ? subMode : 'semi';
    const b = safeObj(bundle);
    const cast = safeObj(b.castAndWorldBucket || b.castBucket);
    const scene = safeObj(sceneInfo);

    const charNames = [];
    const seenChars = new Set();
    const pushChar = raw => {
        const n = safeStr(raw);
        if (!n || seenChars.has(n) || charNames.length >= 4) return;
        seenChars.add(n);
        charNames.push(n);
    };
    if (typeof scene.characters === 'string') {
        for (const part of scene.characters.split(/[、,，/｜|\s]+/)) pushChar(part);
    } else {
        for (const c of safeArr(scene.characters)) pushChar(c);
    }
    for (const c of safeArr(cast.characters)) pushChar(typeof c === 'string' ? c : c?.name);

    const location = safeStr(scene.location || scene.stage);
    const topicClean = stripOracleTags(String(recentText || ''))
        .replace(/\s+/g, ' ')
        .trim();
    const topicSnippet = topicClean.length > 96 ? topicClean.slice(-96) : topicClean;

    const queries = [];
    if (mode === 'sandbox') {
        const q1Parts = [
            `围绕${charNames.length ? charNames.join('、') : '当前在场人物'}`,
            location ? `在「${location}」` : '',
            topicSnippet ? `（近期语境：${topicSnippet}）` : '',
            '，查找原著中的人物相处细节、性格习惯、说话口吻反差与关系渊源。',
        ];
        queries.push(q1Parts.filter(Boolean).join(''));

        const corpusName = safeStr(b.corpus?.name);
        const glossaryTerms = safeArr(cast.glossary)
            .map(g => (typeof g === 'string' ? safeStr(g) : safeStr(g?.term || g?.name || g?.title)))
            .filter(Boolean)
            .slice(0, 4);
        const worldTopic = glossaryTerms.length
            ? glossaryTerms.join('、')
            : safeStr(b.corpus?.worldPremise || cast.worldPremise).slice(0, 60);
        if (corpusName || worldTopic || location) {
            queries.push(`查找${corpusName ? `《${corpusName}》` : '原著'}中与${worldTopic || location || '当前世界风土与势力规则'}相关的世界设定、风土日常与环境细节描写。`);
        }
    } else {
        const q1Parts = [
            `围绕${charNames.length ? charNames.join('、') : '当前在场人物'}`,
            location ? `在「${location}」` : '',
            topicSnippet ? `（近期语境：${topicSnippet}）` : '',
            '，查找原著中的相处细节、性格习惯、说话口吻与历史渊源。',
        ];
        queries.push(q1Parts.filter(Boolean).join(''));

        const anchors = safeArr(b.futureBucket?.lookaheadAnchors).slice(0, 2);
        const anchorTitles = anchors.map(a => safeStr(a?.title)).filter(Boolean);
        const keyItems = [];
        for (const a of anchors) {
            for (const item of safeArr(a?.keyItems)) {
                const it = safeStr(item);
                if (it && !keyItems.includes(it) && keyItems.length < 4) keyItems.push(it);
            }
        }
        if (anchorTitles.length) {
            queries.push(`查找与后续篇章「${anchorTitles.join('」「')}」${keyItems.length ? `及关键物件「${keyItems.join('、')}」` : ''}相关的前因筹备、伏笔线索与人物动向。`);
        }
    }

    const cleaned = queries.map(safeStr).filter(Boolean).slice(0, 2);
    return cleaned.length ? cleaned : ['查找当前在场人物的原著性格细节、相处习惯与近期事件背景。'];
}

function buildRecentChatOverride(ctx, explicit = null) {
    const source = Array.isArray(explicit) && explicit.length
        ? explicit
        : safeArr(ctx?.chat).filter(m => m && (safeStr(m.mes) || safeStr(m.text) || safeStr(m.content)));
    return source
        .slice(-6)
        .map(m => {
            const roleRaw = safeStr(m?.role).toLowerCase();
            const role = (roleRaw === 'user' || m?.is_user === true) ? 'user' : 'assistant';
            const content = stripOracleTags(m?.content ?? m?.text ?? m?.mes ?? '').slice(0, 600);
            return content ? { role, content } : null;
        })
        .filter(Boolean);
}

export function mergeLibrarianIntoBundle(bundle, libResponse, {
    subMode = 'semi',
    cursorOrder = null,
    mainPromptText = '',
    queries = [],
} = {}) {
    if (!bundle || typeof bundle !== 'object') return bundle;
    const mode = ['canon', 'semi', 'sandbox'].includes(subMode || bundle.subMode)
        ? (subMode || bundle.subMode)
        : 'semi';
    const isSandbox = mode === 'sandbox';
    const resolvedCursor = numOrNull(
        cursorOrder !== null && cursorOrder !== undefined
            ? cursorOrder
            : (isSandbox ? (bundle.corpus?.baselineOrder ?? bundle.corpus?.cursorOrder) : bundle.corpus?.cursorOrder),
    );
    const res = safeObj(libResponse?.result);
    const results = safeArr(res.results).length
        ? safeArr(res.results)
        : (res.scenes || res.outlines || res.guide || res.characters ? [res] : []);

    const hay = normalizeText(mainPromptText);
    const seenScenes = new Set();
    const pastScenes = [];
    const futureScenes = [];
    const guideParts = [];
    const outlines = [];
    const seenOutlines = new Set();
    const characters = [];
    const seenChars = new Set();

    for (const entry of results) {
        const item = safeObj(entry);
        const guideText = stripOracleTags(item.guide || '');
        if (guideText && !guideParts.includes(guideText)) guideParts.push(guideText);

        for (const rawSc of safeArr(item.scenes)) {
            const sc = safeObj(rawSc);
            const nodeId = safeStr(sc.node_id || sc.nodeId);
            const title = safeStr(sc.title || nodeId);
            const ord = numOrNull(sc.order);
            const dedupeKey = nodeId || `${title}|${ord ?? ''}`;
            if (!dedupeKey || seenScenes.has(dedupeKey)) continue;
            seenScenes.add(dedupeKey);

            const rawText = stripOracleTags(sc.text || sc.prose || sc.excerpt || '');
            if (!rawText) continue;
            const isFuture = sc.isFuture === true || (resolvedCursor !== null && ord !== null && ord > resolvedCursor);

            if (isFuture) {
                if (isSandbox) continue; // Filter out future main-plot spoilers in sandbox mode.
                if (futureScenes.length >= 4) continue;
                futureScenes.push({
                    nodeId,
                    arcId: safeStr(sc.arc_id || sc.arcId),
                    arcTitle: safeStr(sc.arc_title || sc.arcTitle),
                    order: ord,
                    title,
                    timelineTag: safeStr(sc.timelineTag),
                    excerpt: rawText.slice(0, 900),
                    forDirectorOnly: true,
                });
            } else {
                if (pastScenes.length >= 4) continue;
                const norm = normalizeText(rawText);
                if (hay.length >= DEDUPE_MIN_LEN && norm.length >= DEDUPE_MIN_LEN && hay.includes(norm)) {
                    continue;
                }
                pastScenes.push({
                    nodeId,
                    arcId: safeStr(sc.arc_id || sc.arcId),
                    arcTitle: safeStr(sc.arc_title || sc.arcTitle),
                    order: ord,
                    title,
                    timelineTag: safeStr(sc.timelineTag),
                    excerpt: rawText.slice(0, 900),
                });
            }
        }

        for (const rawOl of safeArr(item.outlines)) {
            const ol = safeObj(rawOl);
            const arcId = safeStr(ol.arc_id || ol.arcId);
            const title = safeStr(ol.title || arcId);
            const ord = numOrNull(ol.order);
            const text = stripOracleTags(ol.outline_text || ol.description || ol.text || '').slice(0, 420);
            if (!text) continue;
            if (isSandbox && resolvedCursor !== null && ord !== null && ord > resolvedCursor) continue;
            const key = arcId || `${title}|${ord ?? ''}`;
            if (seenOutlines.has(key) || outlines.length >= 6) continue;
            seenOutlines.add(key);
            outlines.push({ arcId, title, order: ord, text });
        }

        for (const rawCh of safeArr(item.characters)) {
            const ch = safeObj(rawCh);
            const name = safeStr(ch.name);
            const body = stripOracleTags(ch.body || ch.summary || '').slice(0, 500);
            if (!name || !body || seenChars.has(name) || characters.length >= 4) continue;
            seenChars.add(name);
            characters.push({ name, body });
        }
    }

    const effectiveQueries = safeArr(queries).length
        ? safeArr(queries).map(safeStr).filter(Boolean)
        : results.map(r => safeStr(r?.query)).filter(Boolean);

    bundle.librarianBucket = {
        used: true,
        cached: Boolean(res.cached),
        engineUsed: safeStr(res.engineUsed || results[0]?.engine || 'librarian'),
        queries: effectiveQueries,
        guide: guideParts.join('\n').slice(0, 900),
        pastScenes,
        futureScenes,
        outlines,
        characters,
    };
    return bundle;
}

export async function askLibrarianGuarded({
    host = globalThis,
    ctx = null,
    state = null,
    queries = [],
    purpose = 'canon',
    force = false,
    currentOrder = undefined,
    recentChatOverride = null,
    onProgress = null,
    signal = null,
} = {}) {
    if (signal?.aborted) return { ok: false, skipped: true, reason: 'aborted' };
    const probe = probeLoreCodex(host);
    if (probe.tier !== 'v2' || !probe.capabilities.supportsAskLibrarian) {
        return { ok: false, skipped: true, reason: 'unavailable' };
    }
    const queryList = safeArr(queries).map(safeStr).filter(Boolean).slice(0, 2);
    if (!queryList.length) {
        return { ok: false, skipped: true, reason: 'empty_queries' };
    }
    const st = safeObj(state?.lorecodexState);
    const floor = Number(ctx?.chat?.length) || 0;
    const lastFloor = Number.isFinite(Number(st.lastLibrarianFloor)) ? Number(st.lastLibrarianFloor) : -999;
    const cursorChanged = st.canonCursorOrder !== st.lastLibrarianCursor;
    if (!force && purpose !== 'manual' && !cursorChanged && floor - lastFloor < LIBRARIAN_COOLDOWN_FLOORS) {
        return { ok: false, skipped: true, reason: 'cooldown' };
    }

    const role = purpose === 'inspiration' ? 'inspiration' : 'canon';
    const corpusId = safeStr(st.corpusId || probe.corpusId);
    const isSandbox = state?.lorecodexSubMode === 'sandbox';
    const maxOrder = currentOrder !== undefined
        ? numOrNull(currentOrder)
        : numOrNull(isSandbox
            ? (state?.lorecodexBaselineOrder ?? st.canonCursorOrder ?? probe.binding?.effectiveMaxOrder)
            : (st.canonCursorOrder ?? probe.binding?.effectiveMaxOrder));
    const lookaheadSteps = numOrNull(st.lookaheadSteps) ?? (state?.lorecodexSubMode === 'canon' ? 4 : state?.lorecodexSubMode === 'semi' ? 5 : 0);
    const chatOverride = buildRecentChatOverride(ctx, recentChatOverride);

    try {
        // Strictly do NOT call prepareOraclePlanning (would overwrite Story Oracle caches).
        const payload = {
            queries: queryList,
            role,
            corpusId,
            currentOrder: maxOrder,
            maxOrder,
            lookaheadSteps,
            callerLabel: '初月·典籍',
            showUiFeedback: true,
            ...(chatOverride.length ? { recentChatOverride: chatOverride } : {}),
            ...(typeof onProgress === 'function' ? { onProgress } : {}),
            signal,
            callIndex: 1,
            callTotal: 1,
        };
        const res = await withTimeout(
            probe.api.askLibrarian(payload),
            LIBRARIAN_TIMEOUT_MS,
            signal,
            'librarian_timeout',
        );
        const obj = safeObj(res);
        const cleaned = typeof obj.text === 'string'
            ? { ...obj, text: stripOracleTags(obj.text) }
            : obj;
        return {
            ok: Boolean(cleaned.ok !== false && !cleaned.error),
            skipped: false,
            role,
            queries: queryList,
            result: cleaned,
        };
    } catch (err) {
        return {
            ok: false,
            skipped: false,
            role,
            queries: queryList,
            reason: err?.name === 'AbortError' ? 'aborted' : (err?.message || 'librarian_error'),
        };
    }
}
