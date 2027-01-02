import { probeLoreCodex, listAvailableCorpora, extractOverviewChapters, sampleWindow, dedupeCrossSource, askLibrarianGuarded, buildLibrarianQueries, mergeLibrarianIntoBundle } from './lorecodex-bridge.js';
import {
    calibrateScale, detectNarrativePhase, assignSlotMotifs, validateLoreCodexEvent,
    lorecodexPrompt, lorecodexDirectorReminder, buildPoolMessages,
    buildUnlockMessages, verifyUnlockQuotes, buildEpisodeInjection,
} from './lorecodex-writing.js';
import { episodeLength, sceneFields } from './major-events.js';
import { reindexEndings, endingPrompt, progressLength, validFloor, MIN_PROGRESS_LENGTH } from './event-progress.js';
import { checked } from './ai-output.js';
import { rememberInspiration } from './inspiration.js';
import { choose, KEY, sceneData, chatIdentity } from './engine.js';
import { GenerationError, parseGenerationJSON, readGenerationText } from './generation-errors.js';
import { crisisRule, addPlotBrief } from './crises.js';
import { headerMessages, pendingHeader } from './headers.js';
import { requestReading, reading } from './story-text.js';
import { floorMarker, selectedSwipe } from './floor-markers.js';

const SUB_MODES = ['canon', 'semi', 'sandbox'];
const SUB_MODE_LABELS = Object.freeze({
    canon: '还原原作',
    semi: '半还原',
    sandbox: '沙盒',
});
const VALID_NODE_STATUS = new Set(['pending', 'active', 'done', 'diverged', 'skipped', 'blocked_broken']);
const MAX_DIVERGENCE_NOTES = 24;
const MAX_CHECKPOINTS = 12;
const POOL_MAX_TURNS = 5;
const BRIDGE_GLOBAL_KEY = 'ChuyueLoreCodexBridge';
const PLAN_CHANGED_EVENT = 'chuyue:lorecodex-plan-changed';
const NO_OP_DIVERGENCE_RE = /^(无|暂无|没有|无明显改变|无明显变化|无变化|无偏移|未改变|none|n\/a|null|-|—|–)$/i;

const DEFAULT_LOOKAHEAD = Object.freeze({
    canon: 4,
    semi: 5,
    sandbox: 0,
});

function bridgeHosts() {
    const out = [];
    const seen = new Set();
    const push = h => {
        if (!h || typeof h !== 'object' || seen.has(h)) return;
        seen.add(h);
        out.push(h);
    };
    push(globalThis);
    try { if (typeof window !== 'undefined') push(window); } catch {}
    try { if (typeof window !== 'undefined' && window.parent && window.parent !== window) push(window.parent); } catch {}
    return out;
}

function fnv1a32(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
        h ^= value.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

function clampInt(value, fallback, min = 0, max = 1000000) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function assistantTurns(chat) {
    if (!Array.isArray(chat)) return 0;
    return chat.filter(m => validFloor(m, floorMarker(m)?.confirmedFloor === true)).length;
}

function lookaheadFor(subMode) {
    return Object.hasOwn(DEFAULT_LOOKAHEAD, subMode) ? DEFAULT_LOOKAHEAD[subMode] : DEFAULT_LOOKAHEAD.semi;
}

function defaultLoreCodexState(subMode = 'semi') {
    return {
        schemaVersion: 1,
        corpusId: '',
        corpusName: '',
        orderLabel: '章节进度',
        suggestedWritingStyle: null,

        canonCursorOrder: null,
        savedCanonCursorOrder: null,
        cursorSource: 'init_sync',
        lookaheadSteps: lookaheadFor(subMode),

        phase: 'interlude',
        interludeTurns: 0,
        turnsSinceLastEvent: 0,
        lastCanonArcId: '',
        lastCanonOrder: null,
        approachingArcId: '',

        nodeStates: {},
        divergenceScore: 0,
        divergenceNotes: [],

        unlockCache: null,

        lorePoolKey: '',
        poolGenTurn: 0,
        lastLibrarianFloor: -1,
        lastLibrarianCursor: null,
        floorCheckpoints: [],
    };
}

function normalizeNodeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const status = VALID_NODE_STATUS.has(raw.status) ? raw.status : 'pending';
    return {
        status,
        order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : null,
        arcId: typeof raw.arcId === 'string' ? raw.arcId.slice(0, 120) : '',
        title: typeof raw.title === 'string' ? raw.title.slice(0, 40) : '',
        updatedFloor: Number.isInteger(raw.updatedFloor) ? raw.updatedFloor : 0,
        ...(typeof raw.reason === 'string' && raw.reason ? { reason: raw.reason.slice(0, 120) } : {}),
        ...(raw.routeShifted ? { routeShifted: true } : {}),
        ...(typeof raw.episodeId === 'string' && raw.episodeId ? { episodeId: raw.episodeId } : {}),
    };
}

function normalizePhase(value) {
    if (value === 'approaching' || value === 'canon_window' || value === 'interlude') return value;
    return 'interlude';
}

function phaseLabel(phase, subTag = null) {
    if (phase === 'canon_window') return '原典窗口';
    if (phase === 'approaching') return '山雨欲来';
    if (subTag === 'aftermath') return '余波未平';
    return '卷间休整';
}

function safeHost() {
    return globalThis;
}

function oneLine(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/｜/g, '∣').trim();
}

export class LoreCodexMode {
    constructor(director) {
        this.d = director;
        this._cachedChapters = new Map();
        this._cachedMaxOrder = new Map();
        this._cachedArcTitles = new Map();
        this._cachedCorpora = null;
        this._syncInFlight = null;
        this._autoSyncedKeys = new Set();
        this._lastTurnNodeDeltas = [];
        this._lastTurnDivAddedIds = [];
        this._liveActivity = '';
        this._lastLibrarianSummary = '';
        this._bridge = {
            apiVersion: 1,
            getActivePlan: (overrideCtx = null) => this.getActivePlan(overrideCtx),
        };
        this.mountBridge();
    }

    mountBridge() {
        for (const h of bridgeHosts()) {
            try { h[BRIDGE_GLOBAL_KEY] = this._bridge; } catch {}
        }
    }

    unmountBridge() {
        for (const h of bridgeHosts()) {
            try {
                if (h[BRIDGE_GLOBAL_KEY] === this._bridge) delete h[BRIDGE_GLOBAL_KEY];
            } catch {}
        }
    }

    emitPlanChanged() {
        for (const h of bridgeHosts()) {
            try {
                if (typeof h.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                    h.dispatchEvent(new CustomEvent(PLAN_CHANGED_EVENT));
                }
            } catch {}
        }
    }

    getActivePlan(overrideCtx = null) {
        const ctx = overrideCtx || this.d.context?.();
        if (!ctx) return null;
        const rawMetaState = ctx?.chatMetadata?.[KEY];
        const s = (typeof this.d.viewState === 'function' ? this.d.viewState(ctx) : null)
            || (rawMetaState && typeof rawMetaState === 'object' ? rawMetaState : null);
        if (!s || !s.enabled || !s.lorecodexMode) return null;

        const subMode = SUB_MODES.includes(s.lorecodexSubMode) ? s.lorecodexSubMode : 'semi';
        const rawSt = s.lorecodexState && typeof s.lorecodexState === 'object' && !Array.isArray(s.lorecodexState)
            ? s.lorecodexState
            : defaultLoreCodexState(subMode);
        const corpusId = typeof rawSt.corpusId === 'string' ? rawSt.corpusId : '';
        const corpusName = typeof rawSt.corpusName === 'string' ? rawSt.corpusName : '';
        const cursorOrder = rawSt.canonCursorOrder === null || rawSt.canonCursorOrder === undefined
            ? null
            : (Number.isFinite(Number(rawSt.canonCursorOrder)) ? Number(rawSt.canonCursorOrder) : null);
        const orderLabel = typeof rawSt.orderLabel === 'string' && rawSt.orderLabel ? rawSt.orderLabel : '章节进度';
        const phase = normalizePhase(rawSt.phase);
        const chapters = this._cachedChapters.get(corpusId) || [];
        const currentArcTitle = (rawSt.approachingArcId && this._cachedArcTitles.get(rawSt.approachingArcId))
            || (rawSt.lastCanonArcId && this._cachedArcTitles.get(rawSt.lastCanonArcId))
            || chapters.find(c => c.order === cursorOrder)?.title
            || '';
        const cal = calibrateScale(null, subMode, phase, s.lorecodexInterludePace || 'balanced');
        const anchorA = rawSt.lastCanonArcId ? { arcId: rawSt.lastCanonArcId, order: rawSt.lastCanonOrder ?? null } : null;
        const anchorB = rawSt.approachingArcId ? { arcId: rawSt.approachingArcId, title: this._cachedArcTitles.get(rawSt.approachingArcId) || '' } : null;
        const phaseInfo = detectNarrativePhase({
            subMode,
            cursor: cursorOrder,
            anchorA,
            anchorB,
            interludeTurns: Number(rawSt.interludeTurns) || 0,
            targetGapTurns: cal?.targetGapTurns || 5,
            unlockCache: rawSt.unlockCache || null,
            activeEpisode: s.lorecodexEpisode || null,
        });

        const ep = s.lorecodexEpisode && typeof s.lorecodexEpisode === 'object' ? s.lorecodexEpisode : null;
        const pendingEv = !ep && s.pendingEvent?.event && typeof s.pendingEvent.event === 'object' ? s.pendingEvent.event : null;
        const activeEpOrPending = ep || pendingEv;
        let activeEvent = null;
        if (activeEpOrPending) {
            const ev = ep ? (ep.event || {}) : pendingEv;
            const turns = ep ? Math.max(0, Number(ep.turns) || 0) : 0;
            const duration = ep ? Math.max(1, Number(ep.duration) || 1) : Math.max(1, Number(ev.duration) || 1);
            const due = ep ? (turns + 1 >= duration) : false;
            const nodeId = Number(ev.nodeId) || 0;
            const ref = ev.canonRef && typeof ev.canonRef === 'object' ? ev.canonRef : null;
            const refOrder = ref?.order !== undefined && ref?.order !== null && Number.isFinite(Number(ref.order))
                ? Number(ref.order)
                : null;
            activeEvent = {
                id: String(ep?.id || ev.id || ''),
                title: String(ev.title || ''),
                summary: String(ev.summary || ev.content || ''),
                core: String(ev.core || ''),
                guidance: String(
                    due
                        ? (ev.closing || ev.core || ev.summary || ev.content || '')
                        : (turns > 0
                            ? (ev.development || ev.core || ev.summary || ev.content || '')
                            : (ev.core || ev.summary || ev.content || ''))
                ),
                stage: turns === 0 ? 'opening' : (due ? 'closing' : 'ongoing'),
                turns,
                duration,
                isInterlude: !(nodeId > 0),
                arcId: String(ref?.arcId || ev.arcId || ''),
                order: refOrder,
            };
        }

        const nodeStates = rawSt.nodeStates && typeof rawSt.nodeStates === 'object' ? rawSt.nodeStates : {};
        const nodeValues = Object.values(nodeStates).filter(n => n && typeof n === 'object');
        const divergenceNotes = Array.isArray(rawSt.divergenceNotes)
            ? rawSt.divergenceNotes.filter(n => n && n.summary).slice(-6).map(n => String(n.summary))
            : [];

        return {
            active: true,
            chatId: String(ctx?.chatId || ''),
            owner: String(s.owner || ''),
            corpusId,
            corpusName,
            subMode,
            subModeLabel: SUB_MODE_LABELS[subMode] || subMode,
            phase,
            phaseLabel: phaseLabel(phase, phaseInfo?.subTag),
            cursorOrder,
            baselineOrder: s.lorecodexBaselineOrder ?? null,
            orderLabel,
            currentArcTitle,
            activeEvent,
            divergenceNotes,
            completedArcs: nodeValues
                .filter(n => n.status === 'done')
                .slice(-8)
                .map(n => ({ arcId: n.arcId || '', order: n.order ?? null, title: n.title || '' })),
            divergedArcs: nodeValues
                .filter(n => n.status === 'diverged' || n.status === 'blocked_broken')
                .slice(-8)
                .map(n => ({ arcId: n.arcId || '', order: n.order ?? null, title: n.title || '', reason: n.reason || '' })),
        };
    }

    ensureState(ctx, s) {
        if (!s) return null;
        const subMode = SUB_MODES.includes(s.lorecodexSubMode) ? s.lorecodexSubMode : 'semi';
        const base = defaultLoreCodexState(subMode);
        const raw = s.lorecodexState && typeof s.lorecodexState === 'object' && !Array.isArray(s.lorecodexState)
            ? s.lorecodexState
            : {};
        const nodeStates = {};
        if (raw.nodeStates && typeof raw.nodeStates === 'object' && !Array.isArray(raw.nodeStates)) {
            for (const [k, v] of Object.entries(raw.nodeStates)) {
                const entry = normalizeNodeEntry(v);
                if (entry) nodeStates[k] = entry;
            }
        }
        const divergenceNotes = Array.isArray(raw.divergenceNotes)
            ? raw.divergenceNotes.filter(n => n && typeof n === 'object' && n.id && n.summary)
                .slice(-MAX_DIVERGENCE_NOTES)
                .map(n => ({
                    id: String(n.id).slice(0, 80),
                    floor: Number.isInteger(n.floor) ? n.floor : 0,
                    order: Number.isFinite(Number(n.order)) ? Number(n.order) : null,
                    ...(typeof n.arcId === 'string' && n.arcId ? { arcId: n.arcId.slice(0, 120) } : {}),
                    impact: n.impact === 'major' ? 'major' : 'minor',
                    summary: String(n.summary).slice(0, 80),
                }))
            : [];
        const floorCheckpoints = Array.isArray(raw.floorCheckpoints)
            ? raw.floorCheckpoints.filter(c => c && typeof c === 'object' && Number.isInteger(c.floor)).slice(-MAX_CHECKPOINTS)
            : [];

        const st = {
            ...base,
            schemaVersion: 1,
            corpusId: typeof raw.corpusId === 'string' ? raw.corpusId : '',
            corpusName: typeof raw.corpusName === 'string' ? raw.corpusName : '',
            orderLabel: typeof raw.orderLabel === 'string' && raw.orderLabel ? raw.orderLabel : '章节进度',
            suggestedWritingStyle: ['natural', 'novel', 'web'].includes(raw.suggestedWritingStyle) ? raw.suggestedWritingStyle : null,
            canonCursorOrder: raw.canonCursorOrder === null || raw.canonCursorOrder === undefined
                ? null
                : (Number.isFinite(Number(raw.canonCursorOrder)) ? Number(raw.canonCursorOrder) : null),
            savedCanonCursorOrder: raw.savedCanonCursorOrder === null || raw.savedCanonCursorOrder === undefined
                ? null
                : (Number.isFinite(Number(raw.savedCanonCursorOrder)) ? Number(raw.savedCanonCursorOrder) : null),
            cursorSource: ['init_sync', 'manual', 'auto_advance', 'sandbox_baseline'].includes(raw.cursorSource)
                ? raw.cursorSource
                : 'init_sync',
            lookaheadSteps: Number.isFinite(Number(raw.lookaheadSteps))
                ? clampInt(raw.lookaheadSteps, lookaheadFor(subMode), 0, 12)
                : lookaheadFor(subMode),
            phase: normalizePhase(raw.phase),
            interludeTurns: clampInt(raw.interludeTurns, 0, 0, 10000),
            turnsSinceLastEvent: clampInt(raw.turnsSinceLastEvent, 0, 0, 10000),
            lastCanonArcId: typeof raw.lastCanonArcId === 'string' ? raw.lastCanonArcId : '',
            lastCanonOrder: raw.lastCanonOrder === null || raw.lastCanonOrder === undefined
                ? null
                : (Number.isFinite(Number(raw.lastCanonOrder)) ? Number(raw.lastCanonOrder) : null),
            approachingArcId: typeof raw.approachingArcId === 'string' ? raw.approachingArcId : '',
            nodeStates,
            divergenceScore: clampInt(raw.divergenceScore, 0, 0, 100),
            divergenceNotes,
            unlockCache: raw.unlockCache && typeof raw.unlockCache === 'object' ? raw.unlockCache : null,
            lorePoolKey: typeof raw.lorePoolKey === 'string' ? raw.lorePoolKey : '',
            poolGenTurn: clampInt(raw.poolGenTurn, 0, 0, 100000),
            lastLibrarianFloor: Number.isInteger(raw.lastLibrarianFloor) ? raw.lastLibrarianFloor : -1,
            lastLibrarianCursor: raw.lastLibrarianCursor === null || raw.lastLibrarianCursor === undefined
                ? null
                : (Number.isFinite(Number(raw.lastLibrarianCursor)) ? Number(raw.lastLibrarianCursor) : null),
            floorCheckpoints,
        };
        if (s.lorecodexState && typeof s.lorecodexState === 'object' && !Array.isArray(s.lorecodexState)) {
            return Object.assign(s.lorecodexState, st);
        }
        s.lorecodexState = st;
        return st;
    }

    current(ctx, s, epoch, signal) {
        const d = this.d;
        return !d.disposed && !signal.aborted && d.epoch === epoch && d.context().chatMetadata === ctx.chatMetadata
            && d.state()?.owner === s.owner && s.enabled && s.lorecodexMode;
    }

    computeLorePoolKey(s) {
        const st = s?.lorecodexState || defaultLoreCodexState(s?.lorecodexSubMode);
        const stateHash = fnv1a32(JSON.stringify([
            Object.entries(st.nodeStates || {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.status]),
            (st.divergenceNotes || []).slice(-8).map(n => n.id),
            st.lastCanonArcId || '',
            st.approachingArcId || '',
        ]));
        return [
            st.corpusId || 'none',
            s?.lorecodexSubMode || 'semi',
            st.canonCursorOrder ?? 'unbounded',
            s?.lorecodexBaselineOrder ?? 'none',
            st.phase || 'interlude',
            stateHash,
            s?.lorecodexPoolGuideId || '',
        ].join('|');
    }

    isPoolExpired(ctx, s) {
        if (!s?.eventPool?.length || !s?.poolGenerated) return true;
        const st = this.ensureState(ctx, s);
        const liveKey = this.computeLorePoolKey(s);
        if (liveKey !== st.lorePoolKey) return true;
        const turns = assistantTurns(ctx?.chat);
        if (turns - (st.poolGenTurn || 0) >= POOL_MAX_TURNS) return true;
        return false;
    }

    invalidatePool(s) {
        if (!s) return;
        s.lorecodexPoolGuideId = null;
        if (s.lorecodexState) {
            s.lorecodexState.lorePoolKey = '';
            s.lorecodexState.unlockCache = null;
        }
    }

    updatePhase(ctx, s, bundle = null) {
        const st = this.ensureState(ctx, s);
        const subMode = s.lorecodexSubMode || 'semi';
        if (subMode === 'sandbox') {
            st.phase = 'interlude';
            st.approachingArcId = '';
            return { phase: 'interlude', subTag: 'free_gap', activeKind: s.lorecodexEpisode ? 'interlude' : null, label: '卷间休整' };
        }
        const cal = calibrateScale(bundle?.authorStyle || null, subMode, st.phase, s.lorecodexInterludePace || 'balanced');
        const anchorB = bundle?.futureBucket?.lookaheadAnchors?.[0] || null;
        const anchorA = bundle?.pastBucket?.lastCompletedArc || (st.lastCanonArcId ? { arcId: st.lastCanonArcId, order: st.lastCanonOrder } : null);
        const rawPhase = detectNarrativePhase({
            subMode,
            cursor: st.canonCursorOrder,
            anchorA,
            anchorB,
            interludeTurns: st.interludeTurns,
            targetGapTurns: cal?.targetGapTurns || 5,
            unlockCache: st.unlockCache,
            activeEpisode: s.lorecodexEpisode || null,
        });
        const phase = normalizePhase(rawPhase?.phase);
        st.phase = phase;
        if (rawPhase?.target?.arcId) st.approachingArcId = String(rawPhase.target.arcId);
        return {
            ...rawPhase,
            phase,
            label: rawPhase?.label || phaseLabel(phase, rawPhase?.subTag),
        };
    }

    async _prewarmOverview(targetCtx, targetState, probe, activeCorpusId, { manual = false } = {}) {
        if (!activeCorpusId || probe?.tier !== 'v2' || typeof probe.api?.executeBookTool !== 'function') return false;
        const cached = this._cachedChapters.get(activeCorpusId) || [];
        if (!manual && cached.length) return false;
        const st = this.ensureState(targetCtx, targetState);
        let overview = null;
        try {
            overview = await probe.api.executeBookTool('lore_get_overview', {}, {
                corpusId: activeCorpusId,
                maxOrder: st.canonCursorOrder ?? probe.binding?.effectiveMaxOrder ?? null,
                lookaheadSteps: 0,
                ctx: targetCtx,
            });
        } catch {
            return false;
        }
        if (!overview || typeof overview !== 'object') return false;
        const { chapters, maxCorpusOrder } = extractOverviewChapters(overview);
        let changed = false;
        if (chapters.length) {
            this._cachedChapters.set(activeCorpusId, chapters);
            for (const ch of chapters) {
                if (ch?.arcId && ch?.title) this._cachedArcTitles.set(ch.arcId, ch.title);
            }
            changed = true;
        }
        if (maxCorpusOrder !== null) {
            this._cachedMaxOrder.set(activeCorpusId, maxCorpusOrder);
            changed = true;
        }
        if (typeof overview.corpusName === 'string' && overview.corpusName.trim() && (!st.corpusName || st.corpusName === activeCorpusId)) {
            st.corpusName = overview.corpusName.trim();
            changed = true;
        }
        if (st.canonCursorOrder === null && maxCorpusOrder !== null) {
            st.canonCursorOrder = maxCorpusOrder;
            st.cursorSource = 'init_sync';
            if (targetState.lorecodexSubMode === 'sandbox' && targetState.lorecodexBaselineOrder == null) {
                targetState.lorecodexBaselineOrder = st.canonCursorOrder;
            }
            changed = true;
        }
        return changed;
    }

    maybeAutoSync(ctx, s) {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.viewState(targetCtx);
        if (!targetState?.lorecodexMode || d.disposed) return null;
        const probe = probeLoreCodex(safeHost());
        if (probe.tier !== 'v2') return null;
        const st = this.ensureState(targetCtx, targetState);
        const corpusId = st.corpusId || probe.corpusId || '';
        const chapters = corpusId ? (this._cachedChapters.get(corpusId) || []) : [];
        if (st.corpusId && chapters.length) return null;
        const key = `${targetState.owner || 'default'}|${corpusId || 'none'}`;
        if (this._syncInFlight) return this._syncInFlight;
        if (this._autoSyncedKeys.has(key)) return null;
        this._autoSyncedKeys.add(key);
        const task = this.syncBinding(targetCtx, targetState, { manual: false })
            .catch(() => null)
            .finally(() => {
                if (!d.disposed) d.changed?.();
            });
        return task;
    }

    async syncBinding(ctx, s, { manual = false, corpusId = '' } = {}) {
        if (!manual && !corpusId && this._syncInFlight) return this._syncInFlight;
        const run = this._runSyncBinding(ctx, s, { manual, corpusId });
        if (!corpusId) {
            this._syncInFlight = run.finally(() => {
                if (this._syncInFlight === run) this._syncInFlight = null;
            });
            return this._syncInFlight;
        }
        return run;
    }

    async _runSyncBinding(ctx, s, { manual = false, corpusId = '' } = {}) {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.state(targetCtx);
        if (!targetState) return { ok: false, reason: 'no_chat' };
        const st = this.ensureState(targetCtx, targetState);
        const probe = probeLoreCodex(safeHost());
        let corpora = [];
        if (probe.tier === 'v2') {
            try {
                corpora = await listAvailableCorpora(safeHost());
                this._cachedCorpora = corpora;
            } catch { corpora = []; }
        }
        let stateDirty = false;
        if (corpusId) {
            const matched = corpora.find(c => c.id === corpusId);
            if (matched) {
                st.corpusId = matched.id;
                st.corpusName = matched.name || matched.id;
                if (matched.orderLabel) st.orderLabel = matched.orderLabel;
                if (matched.maxOrderAvailable != null) this._cachedMaxOrder.set(matched.id, matched.maxOrderAvailable);
                if (manual || st.canonCursorOrder === null) {
                    st.canonCursorOrder = matched.defaultMaxOrder ?? matched.maxOrderAvailable ?? 0;
                    st.cursorSource = manual ? 'manual' : 'init_sync';
                }
                this.invalidatePool(targetState);
                stateDirty = true;
                await this._prewarmOverview(targetCtx, targetState, probe, st.corpusId, { manual });
                if (stateDirty) d.save(targetCtx, targetState);
                return { ok: true, probe, corpusId: st.corpusId, corpusName: st.corpusName, corpora };
            }
        }
        if (probe.ok && (manual || !st.corpusId)) {
            const id = probe.corpusId || corpora[0]?.id || st.corpusId || '';
            const meta = corpora.find(c => c.id === id);
            const name = meta?.name || (probe.corpusName && probe.corpusName !== id ? probe.corpusName : '') || st.corpusName || probe.corpusName || id;
            if (id) {
                const idChanged = st.corpusId !== id;
                const nameChanged = Boolean(name && st.corpusName !== name);
                st.corpusId = id;
                st.corpusName = name;
                if (meta?.orderLabel) st.orderLabel = meta.orderLabel;
                if (meta?.maxOrderAvailable != null) this._cachedMaxOrder.set(id, meta.maxOrderAvailable);
                const bindingOrder = probe.binding?.effectiveMaxOrder;
                const hasBindingOrder = bindingOrder !== null && bindingOrder !== undefined && bindingOrder !== '' && Number.isFinite(Number(bindingOrder));
                if (st.canonCursorOrder === null || (manual && !targetState.lorecodexEpisode && hasBindingOrder)) {
                    const effective = hasBindingOrder ? Number(bindingOrder) : (meta?.defaultMaxOrder ?? meta?.maxOrderAvailable ?? null);
                    if (effective !== null && Number.isFinite(Number(effective))) {
                        st.canonCursorOrder = Number(effective);
                        st.cursorSource = manual ? 'manual' : 'init_sync';
                        if (targetState.lorecodexSubMode === 'sandbox' && targetState.lorecodexBaselineOrder == null) {
                            targetState.lorecodexBaselineOrder = st.canonCursorOrder;
                        }
                        stateDirty = true;
                    }
                }
                if (idChanged || nameChanged) stateDirty = true;
                if (idChanged || manual) this.invalidatePool(targetState);
            }
        }
        const activeId = st.corpusId || probe.corpusId || '';
        if (probe.tier === 'v2' && activeId) {
            const prewarmed = await this._prewarmOverview(targetCtx, targetState, probe, activeId, { manual });
            if (prewarmed) stateDirty = true;
        }
        if (stateDirty) d.save(targetCtx, targetState);
        return { ok: probe.ok, probe, corpusId: st.corpusId, corpusName: st.corpusName, corpora };
    }

    setCursor(ctx, s, nextOrder, source = 'manual') {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.state(targetCtx);
        if (!targetState) return false;
        const st = this.ensureState(targetCtx, targetState);
        const oldOrder = st.canonCursorOrder;
        const normalized = nextOrder === null || nextOrder === '' || nextOrder === undefined
            ? null
            : Math.max(0, Math.round(Number(nextOrder)));
        if (normalized !== null && !Number.isFinite(normalized)) return false;
        st.canonCursorOrder = normalized;
        st.cursorSource = source;
        if (targetState.lorecodexSubMode === 'sandbox') {
            targetState.lorecodexBaselineOrder = normalized;
        }
        if (oldOrder !== null && normalized !== null && normalized < oldOrder) {
            for (const [k, entry] of Object.entries(st.nodeStates)) {
                if (entry.order != null && entry.order > normalized && entry.status === 'active') {
                    delete st.nodeStates[k];
                }
            }
        }
        st.unlockCache = null;
        this.updatePhase(targetCtx, targetState);
        this.invalidatePool(targetState);
        d.invalidatePool(targetState);
        d.save(targetCtx, targetState);
        this.emitPlanChanged();
        return true;
    }

    async resyncCursorFromRecent(ctx, s) {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.state(targetCtx);
        if (!targetState) return false;
        const probe = probeLoreCodex(safeHost());
        if (!probe.ok) return false;
        const bindingOrder = probe.binding?.effectiveMaxOrder;
        if (bindingOrder !== null && bindingOrder !== undefined && bindingOrder !== '' && Number.isFinite(Number(bindingOrder))) {
            return this.setCursor(targetCtx, targetState, Number(bindingOrder), 'manual');
        }
        return false;
    }

    clearDivergence(ctx, s) {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.state(targetCtx);
        if (!targetState) return false;
        const st = this.ensureState(targetCtx, targetState);
        st.divergenceNotes = [];
        st.divergenceScore = 0;
        for (const entry of Object.values(st.nodeStates)) {
            if (entry.status === 'diverged' || entry.status === 'blocked_broken') {
                entry.status = 'pending';
                delete entry.reason;
            }
        }
        st.unlockCache = null;
        this.invalidatePool(targetState);
        d.invalidatePool(targetState);
        d.save(targetCtx, targetState);
        this.emitPlanChanged();
        return true;
    }

    switchSubMode(ctx, s, nextSubMode) {
        const d = this.d;
        const targetCtx = ctx || d.context();
        const targetState = s || d.state(targetCtx);
        if (!targetState || !SUB_MODES.includes(nextSubMode)) return false;
        if (d.busy) throw new Error('请等待主聊天生成结束后切换典籍子模式');
        const st = this.ensureState(targetCtx, targetState);
        const prev = targetState.lorecodexSubMode || 'semi';
        if (prev === nextSubMode) return true;

        // Smooth handoff per 07 §3.2 — NEVER delete nodeStates, divergenceNotes, corpusId, or history.
        if (prev === 'canon' && nextSubMode === 'semi') {
            let promoted = 0;
            for (const entry of Object.values(st.nodeStates)) {
                if (entry.status === 'blocked_broken') {
                    entry.status = 'diverged';
                    promoted++;
                }
            }
            if (promoted) st.divergenceScore = Math.min(100, (st.divergenceScore || 0) + promoted * 12);
            if (targetState.lorecodexEpisode) targetState.lorecodexEpisode.subMode = 'semi';
        } else if (prev === 'semi' && nextSubMode === 'canon') {
            st.unlockCache = null;
            if (targetState.lorecodexEpisode) targetState.lorecodexEpisode.subMode = 'canon';
        } else if (nextSubMode === 'sandbox') {
            st.savedCanonCursorOrder = st.canonCursorOrder;
            if (targetState.lorecodexBaselineOrder == null) {
                targetState.lorecodexBaselineOrder = st.canonCursorOrder ?? 0;
            }
            st.canonCursorOrder = targetState.lorecodexBaselineOrder;
            st.cursorSource = 'sandbox_baseline';
            st.phase = 'interlude';
            st.approachingArcId = '';
            st.unlockCache = null;
            if (targetState.lorecodexEpisode) {
                targetState.lorecodexEpisode.subMode = 'sandbox';
                if (targetState.lorecodexEpisode.event?.nodeId > 0) {
                    targetState.lorecodexEpisode.event.nodeId = 0;
                    targetState.lorecodexEpisode.event.canonRef = null;
                }
            }
        } else if (prev === 'sandbox' && (nextSubMode === 'canon' || nextSubMode === 'semi')) {
            st.canonCursorOrder = st.savedCanonCursorOrder ?? targetState.lorecodexBaselineOrder ?? 0;
            st.savedCanonCursorOrder = null;
            st.cursorSource = 'manual';
            st.unlockCache = null;
            if (targetState.lorecodexEpisode) targetState.lorecodexEpisode.subMode = nextSubMode;
        }

        targetState.lorecodexSubMode = nextSubMode;
        st.lookaheadSteps = lookaheadFor(nextSubMode);
        this.updatePhase(targetCtx, targetState);
        this.invalidatePool(targetState);
        d.invalidatePool(targetState);
        d.cancelFill();
        d.save(targetCtx, targetState);
        this.emitPlanChanged();
        return true;
    }

    getStatusView(ctx, s) {
        const targetCtx = ctx || this.d.context();
        const targetState = s || this.d.viewState(targetCtx);
        const probe = probeLoreCodex(safeHost());
        const st = targetState ? this.ensureState(targetCtx, targetState) : defaultLoreCodexState('semi');
        const subMode = targetState?.lorecodexSubMode || 'semi';
        const corpusId = st.corpusId || probe.corpusId || '';
        const chapters = this._cachedChapters.get(corpusId) || [];
        const maxCorpusOrder = this._cachedMaxOrder.get(corpusId) ?? null;
        const arcTitle = (st.approachingArcId && this._cachedArcTitles.get(st.approachingArcId))
            || (st.lastCanonArcId && this._cachedArcTitles.get(st.lastCanonArcId))
            || chapters.find(c => c.order === st.canonCursorOrder)?.title
            || '';
        const cal = calibrateScale(null, subMode, st.phase, targetState?.lorecodexInterludePace || 'balanced');
        const anchorA = st.lastCanonArcId ? { arcId: st.lastCanonArcId, order: st.lastCanonOrder } : null;
        const anchorB = st.approachingArcId ? { arcId: st.approachingArcId, title: this._cachedArcTitles.get(st.approachingArcId) || '' } : null;
        const phaseInfo = detectNarrativePhase({
            subMode,
            cursor: st.canonCursorOrder,
            anchorA,
            anchorB,
            interludeTurns: st.interludeTurns,
            targetGapTurns: cal?.targetGapTurns || 5,
            unlockCache: st.unlockCache,
            activeEpisode: targetState?.lorecodexEpisode || null,
        });
        const embeddedWbNote = {
            auto: '自动去重复用主提示词',
            off: '仅以典籍与正文为准',
            supplement: '补充卡内物品/设定条目',
        }[targetState?.lorecodexUseEmbeddedWB || 'auto'];

        const tier = probe.tier === 'v2' ? 2 : probe.tier === 'v1' ? 1 : 0;
        const optedOut = probe.tier === 'opted_out';
        const bound = Boolean(corpusId || probe.corpusId);
        const status = optedOut
            ? 'opted_out'
            : tier >= 2
                ? (bound ? 'ready' : 'unbound')
                : tier === 1
                    ? (bound ? 'v1' : 'unbound')
                    : 'missing';
        const bookTitle = st.corpusName || probe.corpusName || corpusId || '';
        const anchorLabel = Number.isFinite(st.canonCursorOrder)
            ? (arcTitle ? `第 ${st.canonCursorOrder} 章 · ${arcTitle}` : `第 ${st.canonCursorOrder} 章`)
            : (arcTitle || '');
        const cardBook = targetCtx?.characters?.[targetCtx?.characterId]?.data?.character_book;
        const hasEmbeddedWB = Boolean(
            cardBook && (Array.isArray(cardBook.entries) ? cardBook.entries.length > 0 : Object.keys(cardBook.entries || {}).length > 0)
        );

        return {
            probe,
            tier,
            status,
            optedOut,
            bound,
            anchorLabel,
            hasEmbeddedWB,
            bookTitle,
            corpusId,
            hasBook: Boolean(probe.ok && bound),
            cursorOrder: st.canonCursorOrder,
            maxCorpusOrder,
            orderLabel: st.orderLabel || '章节进度',
            currentArcTitle: arcTitle,
            phase: st.phase,
            phaseTag: phaseLabel(st.phase, phaseInfo?.subTag),
            subMode,
            baselineOrder: targetState?.lorecodexBaselineOrder ?? null,
            divergenceCount: st.divergenceNotes.length,
            divergenceScore: st.divergenceScore || 0,
            activeEpisode: targetState?.lorecodexEpisode || null,
            chapters,
            embeddedWbNote,
            autoCursor: targetState?.lorecodexAutoCursor !== false,
            manual: targetState?.lorecodexManual === true,
            librarianEnabled: targetState?.lorecodexLibrarian !== false,
            liveActivity: this._liveActivity || '',
            librarianStatus: this._lastLibrarianSummary || '',
            interludeTurns: st.interludeTurns || 0,
            turnsSinceLastEvent: st.turnsSinceLastEvent || 0,
            pace: targetState?.lorecodexInterludePace || 'balanced',
            corpora: this._cachedCorpora || [],
        };
    }

    _cacheBundleMeta(bundle) {
        const corpusId = bundle?.corpus?.id;
        if (!corpusId) return;
        if (bundle.corpus?.maxCorpusOrder != null) {
            this._cachedMaxOrder.set(corpusId, bundle.corpus.maxCorpusOrder);
        }
        if (Array.isArray(bundle.chapters) && bundle.chapters.length) {
            this._cachedChapters.set(corpusId, bundle.chapters);
            for (const ch of bundle.chapters) {
                if (ch?.arcId && ch?.title) this._cachedArcTitles.set(ch.arcId, ch.title);
            }
        }
        const anchors = bundle.futureBucket?.lookaheadAnchors || [];
        for (const a of anchors) {
            if (a?.arcId && a?.title) this._cachedArcTitles.set(a.arcId, a.title);
        }
        if (bundle.pastBucket?.lastCompletedArc?.arcId && bundle.pastBucket.lastCompletedArc.title) {
            this._cachedArcTitles.set(bundle.pastBucket.lastCompletedArc.arcId, bundle.pastBucket.lastCompletedArc.title);
        }
    }

    decision(ctx, s) {
        const st = this.ensureState(ctx, s);
        const turn = assistantTurns(ctx.chat);
        const subMode = s.lorecodexSubMode || 'semi';
        const pace = s.lorecodexInterludePace || 'balanced';
        const cal = calibrateScale(null, subMode, st.phase, pace);
        const target = Math.max(2, cal?.targetGapTurns || 4);
        const gap = st.turnsSinceLastEvent || 0;
        const signature = ['lc', turn, subMode, st.phase, gap, target, s.lorecodexManual].join('/');
        if (s.nextDecision?.signature !== signature) {
            const prob = s.lorecodexManual ? 0 : gap >= target ? 100 : Math.min(85, Math.round(25 + (gap / target) * 55));
            const roll = this.d.rng(10000);
            const triggered = !s.lorecodexManual && roll < prob * 100;
            s.nextDecision = { signature, roll, triggered, probability: prob };
            this.d.save(ctx, s);
        }
        return s.nextDecision;
    }

    async sample(ctx, s, { recentContext = '', mainPromptText = '', signal } = {}) {
        const st = this.ensureState(ctx, s);
        const subMode = s.lorecodexSubMode || 'semi';
        // Ensure generous lookaheadSteps in canon (4) and semi (5) so director sees future arcs clearly.
        st.lookaheadSteps = lookaheadFor(subMode);
        const bundle = await sampleWindow({
            host: safeHost(),
            ctx,
            state: s,
            recentContext,
            mainPromptText,
            signal,
        });
        if (bundle) {
            if (bundle.corpus?.id && !st.corpusId) st.corpusId = bundle.corpus.id;
            if (bundle.corpus?.name) st.corpusName = bundle.corpus.name;
            if (bundle.corpus?.orderLabel) st.orderLabel = bundle.corpus.orderLabel;
            if (st.canonCursorOrder === null && bundle.corpus?.cursorOrder != null) {
                st.canonCursorOrder = bundle.corpus.cursorOrder;
            }
            this._cacheBundleMeta(bundle);
            if (mainPromptText && typeof dedupeCrossSource === 'function' && !bundle.meta?.deduped) {
                dedupeCrossSource(bundle, mainPromptText);
            }
        }
        return bundle;
    }

    async discussionContext(ctx, s, signal, mainPromptText = '') {
        const st = this.ensureState(ctx, s);
        const probe = probeLoreCodex(safeHost());
        if (!probe.ok) {
            return {
                role: 'system',
                content: `【典籍模式快照】当前书库状态：${probe.reason || '未连接 LoreCodex'}。请仅围绕本局正文讨论构想。`,
            };
        }
        let bundle = null;
        try {
            const recentText = reading(ctx, s).recent.map(m => m.text).join('\n');
            bundle = await this.sample(ctx, s, { recentContext: recentText, mainPromptText, signal });
        } catch { bundle = null; }
        const plan = this.getActivePlan(ctx);
        const allChapters = Array.isArray(bundle?.chapters) ? bundle.chapters : (this._cachedChapters.get(st.corpusId) || []);
        const cursor = st.canonCursorOrder;
        const nearbyChapters = cursor !== null
            ? allChapters.filter(ch => ch.order !== null && ch.order >= cursor - 2 && ch.order <= cursor + 5).slice(0, 8)
            : allChapters.slice(0, 8);
        const snap = {
            mode: 'lorecodex',
            subMode: s.lorecodexSubMode || 'semi',
            subModeLabel: SUB_MODE_LABELS[s.lorecodexSubMode || 'semi'] || '半还原',
            phase: st.phase,
            cursorOrder: cursor,
            baselineOrder: s.lorecodexBaselineOrder ?? null,
            orderLabel: st.orderLabel,
            lastCanonArc: bundle?.pastBucket?.lastCompletedArc
                ? { order: bundle.pastBucket.lastCompletedArc.order, title: bundle.pastBucket.lastCompletedArc.title, summary: bundle.pastBucket.lastCompletedArc.summary }
                : (this._cachedArcTitles.get(st.lastCanonArcId) || ''),
            activeEvent: plan?.activeEvent || null,
            surroundingChapters: nearbyChapters.map(ch => ({ order: ch.order, title: ch.title, arcId: ch.arcId })),
            upcomingAnchors: (bundle?.futureBucket?.lookaheadAnchors || []).slice(0, 5).map(a => ({
                order: a.order,
                title: a.title,
                summary: a.summary || '',
                characters: a.characters || [],
                keyItems: a.keyItems || [],
            })),
            presentCharacters: (bundle?.castAndWorldBucket?.characters || bundle?.castBucket?.characters || []).slice(0, 5).map(c => ({
                name: c.name,
                aliases: c.aliases || [c.name],
                traits: String(c.summaryBody || '').slice(0, 600),
            })),
            divergenceNotes: st.divergenceNotes.slice(-8).map(n => n.summary),
            completedArcs: plan?.completedArcs || [],
            divergedArcs: plan?.divergedArcs || [],
            note: s.lorecodexSubMode === 'canon'
                ? '当前为还原原作模式；若构想会改变后续原典关键前提，可提醒用户是否切换半还原。'
                : s.lorecodexSubMode === 'semi'
                    ? '当前为半还原模式；允许蝴蝶效应，可对照前后章节脉络权衡连锁影响。'
                    : '当前为沙盒模式；以起跑线为历史切片，后续走向完全自由，原著人物设定供参考。',
        };
        return {
            role: 'system',
            content: '【典籍模式上下文（供讨论接下来剧情安排参考；本局正文优先于原著资料）】\n' + JSON.stringify(snap).slice(0, 4800),
        };
    }

    async prepare(options = {}) {
        const { manual = false, reroll = false, draw = !manual || reroll } = options;
        const key = reroll ? 'lorecodex-reroll' : draw ? 'lorecodex-roll' : 'lorecodex-pool';
        return this.d.preparations.run(key, () => this.prepareLoreCodex({ ...options, draw, reroll }), manual);
    }

    async prepareLoreCodex({ replace = false, manual = false, reroll = false, draw = true, avoid } = {}) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s || !s.enabled || !s.lorecodexMode || d.disposed || d.busy || d.fill) return false;
        const st = this.ensureState(ctx, s);
        const probe = probeLoreCodex(safeHost());
        if (!probe.ok) {
            d.trace('典籍书库等待', 'warn', probe.reason || '未检测到可用的 LoreCodex 书库。', { tier: probe.tier }, s.owner, '');
            if (manual) throw new Error(probe.reason || '请先在 LoreCodex 绑定原作书库后再生成典籍事件池。');
            return false;
        }
        if (s.lorecodexEpisode && (!manual || (!replace && !reroll))) return false;
        if (!manual && (d.refillBlocked(s, 'lorecodex') || s.lorecodexManual)) return false;

        if ((s.lorecodexPoolGuideId || null) !== (s.discussion.guide?.id || null)) replace = true;
        const shouldSelect = draw && (!s.lorecodexEpisode || reroll);
        if (!replace && !this.isPoolExpired(ctx, s) && s.eventPool.length) {
            d.trace('典籍事件池复用', 'info', '双向窗口与记录指纹未变，继续使用现有候选。', { count: s.eventPool.length }, s.owner, '');
            return !shouldSelect || this.select(ctx, s, reroll);
        }

        const count = s.discussion.guide ? 3 : s.targetCount;
        const controller = new AbortController(), epoch = d.epoch;
        const task = { controller, epoch, owner: s.owner, kind: 'lorecodex', guideId: s.discussion.guide?.id };
        d.fill = task; s.error = ''; d.save(ctx, s);

        const checkReroll = () => {
            if (reroll && d.busy) throw new GenerationError('context-changed', '主聊天正在生成，已保留当前典籍剧情，请稍后重投。');
        };
        const send = async (messages, kind = 'lorecodex') => {
            controller.signal.throwIfAborted();
            if (!this.current(ctx, s, epoch, controller.signal)) throw new Error('典籍准备已取消');
            return d.requestPoolAI(ctx, messages, s, controller, '典籍准备超时', '典籍准备已取消', kind, count);
        };

        try {
            const loading = pendingHeader(s.headerPreset, ctx, controller.signal);
            if (loading) { await loading; controller.signal.throwIfAborted(); }
            if (!st.corpusId) await this.syncBinding(ctx, s, { manual: false });

            const reference = await d.sceneReference(ctx, s, controller.signal, true);
            const { text: mainPromptText, plan } = await d.directorScene(ctx, s, controller.signal, reference);
            const recentText = plan.recent.map(m => m.text).join('\n');

            // 1. Zero-LLM bidirectional window sampling (with generous futureBucket lookahead).
            const bundle = await this.sample(ctx, s, {
                recentContext: recentText,
                mainPromptText,
                signal: controller.signal,
            });
            if (!this.current(ctx, s, epoch, controller.signal)) return false;

            const subMode = s.lorecodexSubMode || 'semi';
            const pastCount = bundle?.pastBucket?.recentUnlockedScenes?.length || 0;
            const futureCount = bundle?.futureBucket?.lookaheadAnchors?.length || 0;
            const charCount = (bundle?.castAndWorldBucket?.characters || bundle?.castBucket?.characters || []).length;
            d.trace(
                '典籍本地采样',
                'info',
                `已读取《${bundle?.corpus?.name || st.corpusName || st.corpusId || '原作书库'}》脉络（过去 ${pastCount} 幕 · 前瞻 ${futureCount} 章 · 人物 ${charCount} 位）`,
                {
                    corpusId: bundle?.corpus?.id || st.corpusId || '',
                    cursorOrder: st.canonCursorOrder,
                    subMode,
                    sampledMs: bundle?.meta?.sampledMs,
                },
                s.owner,
                '',
            );

            // Scheme A: deep askLibrarian retrieval across canon / semi / sandbox when enabled.
            if (s.lorecodexLibrarian !== false && probe.tier === 'v2' && probe.capabilities.supportsAskLibrarian) {
                const queries = buildLibrarianQueries({
                    subMode,
                    bundle,
                    recentText,
                    sceneInfo: {
                        characters: (bundle?.castAndWorldBucket?.characters || bundle?.castBucket?.characters || []).map(c => c.name),
                        location: s.poolScene?.location || '',
                        stage: s.poolScene?.stage || '',
                    },
                });
                const recentChatOverride = (Array.isArray(plan?.recent) && plan.recent.length
                    ? plan.recent
                    : (Array.isArray(ctx?.chat) ? ctx.chat.filter(m => m && (m.mes || m.text)) : []))
                    .slice(-6)
                    .map(m => ({
                        role: (m.role === 'user' || m.is_user) ? 'user' : 'assistant',
                        content: String(m.text ?? m.mes ?? '').trim().slice(0, 600),
                    }))
                    .filter(m => m.content);
                const currentOrder = subMode === 'sandbox'
                    ? (s.lorecodexBaselineOrder ?? st.canonCursorOrder ?? null)
                    : st.canonCursorOrder;
                this._liveActivity = '司书正在翻阅原著…';
                d.changed?.();
                try {
                    const libRes = await askLibrarianGuarded({
                        host: safeHost(),
                        ctx,
                        state: s,
                        queries,
                        purpose: 'canon',
                        force: true,
                        currentOrder,
                        recentChatOverride,
                        signal: controller.signal,
                        onProgress: ev => {
                            const summary = typeof ev === 'string' ? ev.trim() : String(ev?.summary || ev?.message || '').trim();
                            this._liveActivity = summary || '司书正在翻阅原著…';
                            d.changed?.();
                        },
                    });
                    controller.signal.throwIfAborted();
                    if (!this.current(ctx, s, epoch, controller.signal)) return false;
                    if (libRes?.ok) {
                        mergeLibrarianIntoBundle(bundle, libRes, {
                            subMode,
                            cursorOrder: currentOrder,
                            mainPromptText,
                            queries,
                        });
                        const lb = bundle.librarianBucket || {};
                        const sceneCount = (lb.pastScenes?.length || 0) + (lb.futureScenes?.length || 0);
                        const outlineCount = lb.outlines?.length || 0;
                        const engineUsed = lb.engineUsed || libRes.result?.engineUsed || 'librarian';
                        const engineShort = String(engineUsed).replace(/\s*\([^)]*\)\s*$/, '').trim() || engineUsed;
                        const sceneTitles = [...(lb.pastScenes || []), ...(lb.futureScenes || [])].map(sc => sc.title).filter(Boolean);
                        const cached = Boolean(lb.cached);
                        st.lastLibrarianFloor = ctx.chat.length;
                        st.lastLibrarianCursor = st.canonCursorOrder;
                        this._lastLibrarianSummary = `司书已检索（${engineShort} · 命中 ${sceneCount} 幕）`;
                        d.trace(
                            '典籍司书检索',
                            'info',
                            `LoreCodex 司书检索完成（${engineUsed}${cached ? ' · 缓存' : ''} · 命中 ${sceneCount} 段原文 / ${outlineCount} 条章纲）`,
                            { queries, hitScenes: sceneTitles },
                            s.owner,
                            '',
                        );
                    } else if (libRes?.reason === 'aborted') {
                        const err = new Error('典籍司书检索已取消');
                        err.name = 'AbortError';
                        throw err;
                    } else {
                        const reason = libRes?.result?.error || libRes?.reason || '司书检索未返回结果';
                        this._lastLibrarianSummary = '司书本次未命中，已回退本地采样';
                        d.trace('典籍司书检索', 'warn', `LoreCodex 司书检索未完成（${reason}），已回退本地双向窗口。`, { queries }, s.owner, '');
                    }
                } catch (err) {
                    if (err?.name === 'AbortError' || controller.signal.aborted) throw err;
                    this._lastLibrarianSummary = '司书检索异常，已回退本地采样';
                    d.trace('典籍司书检索', 'warn', `LoreCodex 司书检索异常（${err?.message || 'unknown'}），已回退本地双向窗口。`, { queries }, s.owner, '');
                } finally {
                    this._liveActivity = '';
                    d.changed?.();
                }
            }

            // Detect the phase, then refine it with evidence from this request.
            const upcomingAnchors = bundle?.futureBucket?.lookaheadAnchors || [];
            const allowedNodeIds = new Set([0]);
            const nodeMetaMap = new Map();
            upcomingAnchors.forEach((a, idx) => {
                const numericId = Number.isInteger(Number(a.numericId)) && Number(a.numericId) > 0
                    ? Number(a.numericId)
                    : (idx + 1);
                nodeMetaMap.set(numericId, a);
            });

            // Unlock numbers are local to this window. Never reuse them for another chapter or swipe.
            const progressKey = fnv1a32(JSON.stringify([st.corpusId, subMode, st.canonCursorOrder, ctx.chat.length,
                recentText.slice(-3000), [...nodeMetaMap].map(([id, a]) => [id, a.arcId, a.order, a.preconditionHint])]));
            if (st.unlockCache?.progressKey !== progressKey) st.unlockCache = null;
            let phaseInfo = this.updatePhase(ctx, s, bundle);
            if (subMode !== 'sandbox' && upcomingAnchors.length && st.phase !== 'interlude') {
                if (st.unlockCache?.progressKey === progressKey && Array.isArray(st.unlockCache.allowedIds)) {
                    for (const id of st.unlockCache.allowedIds) allowedNodeIds.add(id);
                } else {
                    try {
                        const playerMsgs = ctx.chat.filter(m => m?.is_user).slice(-4).map(m => m.mes || '');
                        const unlockCandidates = [...nodeMetaMap.entries()].map(([id, a]) => ({
                            id,
                            arcId: a.arcId || '',
                            order: a.order,
                            title: a.title,
                            preconditionHint: a.preconditionHint || '',
                        }));
                        const unlockMsgs = buildUnlockMessages({
                            candidates: unlockCandidates,
                            recentNarrative: recentText.slice(-3000),
                            playerMessages: playerMsgs,
                        });
                        const rawUnlock = await send(unlockMsgs, 'lorecodexUnlock');
                        if (!this.current(ctx, s, epoch, controller.signal)) return false;
                        const parsedUnlock = checked(d, controller, () => parseGenerationJSON(readGenerationText(rawUnlock), '典籍前置核对'));
                        const verified = verifyUnlockQuotes(parsedUnlock, recentText);
                        const verifiedAllowed = (verified?.allowed || []).map(x => Number(x.id)).filter(id => nodeMetaMap.has(id));
                        for (const id of verifiedAllowed) allowedNodeIds.add(id);
                        st.unlockCache = {
                            progressKey,
                            allowedIds: verifiedAllowed,
                            allowedArcIds: verifiedAllowed.map(id => nodeMetaMap.get(id).arcId).filter(Boolean),
                            blockedIds: (verified?.blocked || []).map(x => ({ id: Number(x.id), reason: String(x.reason || '') })),
                        };
                    } catch {
                        controller.signal.throwIfAborted();
                        d.trace('典籍前置核对跳过', 'warn', '前置核对失败或超时，本次优先生成卷间原创与伏笔事件。', {}, s.owner, '');
                    }
                }
            }

            if (allowedNodeIds.size > 1) phaseInfo = this.updatePhase(ctx, s, bundle);
            const cal = calibrateScale(bundle?.authorStyle || null, subMode, st.phase, s.lorecodexInterludePace || 'balanced');
            if (cal?.suggestedWritingStyle) st.suggestedWritingStyle = cal.suggestedWritingStyle;

            // 4. Motif assignment + crisis calibration + 9-layer anti-recency-hijack message stack.
            const motifs = assignSlotMotifs(count, subMode, st.phase, phaseInfo?.subTag || null, () => d.rng(10000) / 10000);
            const sceneDataMsg = { role: 'user', content: sceneData(ctx, s, mainPromptText, plan) };
            const historyMsg = this.historyMessage(ctx, s);
            const headerMsgs = headerMessages(s.headerPreset, ctx);
            const briefMsgs = [];
            addPlotBrief(briefMsgs, s.discussion.guide);
            if (avoid) {
                briefMsgs.push({
                    role: 'user',
                    content: `【玩家本次剧情偏好】\n主动放弃：${avoid.title}｜${avoid.core || avoid.content}\n请换一个核心矛盾或介入方式，别只换人物和措辞。`,
                });
            }
            const briefMsg = briefMsgs.map(m => m.content).join('\n') || null;

            const crisis = crisisRule([...headerMsgs], s, d.rng, [], avoid, count, {
                crisisChanceOverride: cal?.crisisChance,
                crisisScaleNote: cal?.crisisScaleNote,
                isMicro: Boolean(cal?.isMicro),
                skipRulesAppend: true,
            });
            const rulesLines = [
                ...(crisis.ideas ? [crisis.ideas] : []),
                `【允许的 nodeId 白名单】0（卷间原创）${allowedNodeIds.size > 1 ? '、' + [...allowedNodeIds].filter(id => id > 0).join('、') : ''}`,
                crisis.eligible ? '本池允许但不要求生成一项重大危机（danger:true，severity:major，weight:20）。' : '本池不生成随机重大危机，danger 默认为 false。',
                cal?.crisisScaleNote || '',
                crisis.canon ? '若原作既定危机在当前阶段确已迫近且前置成立，可同时标 danger:true 与 canonDanger:true。' : '',
                '每项必须包含整数 nodeId（0 为卷间原创，>0 须在白名单内）、arcId（原创填空串）、motif。',
            ].filter(Boolean);
            const rulesMsg = { role: 'system', content: rulesLines.join('\n') };

            const headerText = headerMsgs.map(m => m.content).filter(Boolean).join('\n\n');
            const canonEventsAllowed = [...allowedNodeIds].filter(id => id > 0).map(id => {
                const a = nodeMetaMap.get(id);
                return { nodeId: id, arcId: a?.arcId || '', order: a?.order ?? null, title: a?.title || '' };
            });
            const poolState = {
                ...s,
                targetCount: count,
                headerText,
                lorecodexState: { ...st, subTag: phaseInfo?.subTag || null, canonEventsAllowed },
            };
            const messages = buildPoolMessages(
                bundle,
                poolState,
                sceneDataMsg,
                historyMsg,
                briefMsg,
                rulesMsg,
                { motifs },
            );
            requestReading(messages, plan);

            checkReroll();
            const raw = await send(messages, 'lorecodex');
            const info = {};
            const parsed = checked(d, controller, () => parseGenerationJSON(readGenerationText(raw), '典籍剧情',
                { events: true, strict: s.strictPool, info }));
            if (!Array.isArray(parsed?.events) || !parsed.events.length) {
                throw new GenerationError('invalid-events', '典籍导演未返回有效事件数组');
            }
            const excluded = new Set(avoid ? [avoid.content] : []);
            const accepted = [];
            let hasDanger = false;
            const ctxPack = {
                allowedNodeIds,
                allowCrises: s.allowCrises !== false,
                eligible: crisis.eligible,
                canon: crisis.canon,
                crisisRuleResult: crisis,
                scaleWeights: cal?.slotWeights || {},
                hasDanger: false,
                subMode,
                isMicro: Boolean(cal?.isMicro),
                nodeMetaMap,
            };
            for (const row of parsed.events) {
                if (!row || typeof row !== 'object') continue;
                const content = row.content ?? (!s.strictPool && (row.description ?? row.eventContent));
                const body = typeof content === 'string' ? content.trim() : '';
                const title = typeof row.title === 'string' ? row.title.trim() : '';
                if (!body || !title || excluded.has(body)) continue;
                const validated = validateLoreCodexEvent(row, { ...ctxPack, hasDanger });
                if (!validated || validated.accepted === false) continue;
                const cleanRow = validated.event || validated;
                const danger = cleanRow.danger === true;
                if (danger) hasDanger = true;
                const nodeId = Number.isInteger(Number(cleanRow.nodeId)) ? Number(cleanRow.nodeId) : 0;
                const refMeta = nodeId > 0 ? nodeMetaMap.get(nodeId) : null;
                excluded.add(body);
                accepted.push({
                    id: d.makeId(),
                    title: cleanRow.title || title,
                    content: body,
                    type: typeof cleanRow.type === 'string' ? cleanRow.type.slice(0, 40) : 'situation',
                    weight: danger ? 20 : Math.min(100, Math.max(1, Math.round(Number(cleanRow.weight) || 10))),
                    ...sceneFields(danger ? { ...cleanRow, severity: 'major' } : cleanRow),
                    nodeId,
                    arcId: String(refMeta?.arcId || ''),
                    motif: String(cleanRow.motif || (nodeId > 0 ? 'canon' : 'slice')),
                    ...(refMeta ? { canonRef: { arcId: refMeta.arcId || '', nodeId: String(refMeta.nodeId || nodeId), order: refMeta.order ?? null } } : {}),
                    ...(danger ? { danger: true } : {}),
                    ...(danger && cleanRow.canonDanger ? { canonDanger: true } : {}),
                    status: 'available',
                });
                if (accepted.length >= count) break;
            }
            if ((s.strictPool && (accepted.length !== count || parsed.events.length !== count))
                || (info.truncated && accepted.length < Math.ceil(count * 0.6))) {
                throw new GenerationError('filtered-events', `典籍目标 ${count} 个，有效 ${accepted.length} 个，未达到${s.strictPool ? '严格' : '截断恢复'}要求`);
            }
            if (!accepted.length) throw new GenerationError('filtered-events', '典籍候选均未通过前置或危机校验');

            if (!this.current(ctx, s, epoch, controller.signal)) return false;
            checkReroll();
            const scene = parsed.scene;
            const sceneText = v => typeof v === 'string' ? v.trim() : '';
            s.poolScene = scene && typeof scene === 'object' ? {
                time: sceneText(scene.time),
                location: sceneText(scene.location),
                stage: sceneText(scene.stage),
                characters: Array.isArray(scene.characters) ? scene.characters.map(sceneText).filter(Boolean).join('、') : sceneText(scene.characters),
            } : null;

            // Zero-extra-LLM auto cursor advance & butterfly divergence tracking from parsed.scene
            let planStateChanged = false;
            if (scene && typeof scene === 'object' && subMode !== 'sandbox') {
                const prevCursor = st.canonCursorOrder;
                const prevSource = st.cursorSource;
                const prevPhase = st.phase;
                const prevScore = st.divergenceScore || 0;
                const maxOrder = this._cachedMaxOrder.get(st.corpusId) ?? bundle?.corpus?.maxCorpusOrder ?? null;
                const noteFloor = Math.max(0, (ctx.chat?.length || 1) - 1);
                let autoAdvanced = false;
                let addedDivId = '';

                if (s.lorecodexAutoCursor !== false && Number.isInteger(scene.detectedOrder) && scene.detectedOrder >= 0) {
                    const nextOrder = scene.detectedOrder;
                    const withinMax = maxOrder === null || nextOrder <= maxOrder;
                    if (withinMax && (st.canonCursorOrder === null || nextOrder > st.canonCursorOrder)) {
                        st.canonCursorOrder = nextOrder;
                        st.cursorSource = 'auto_advance';
                        this.updatePhase(ctx, s, bundle);
                        autoAdvanced = true;
                        planStateChanged = true;
                        d.trace(
                            '典籍进度跟进',
                            'info',
                            `已根据近期正文自动跟进至第 ${nextOrder} 章（原${prevCursor !== null ? `第 ${prevCursor} 章` : '未定位'}）。`,
                            { from: prevCursor, to: nextOrder, maxOrder },
                            s.owner,
                            '',
                        );
                    }
                }

                const rawDiv = sceneText(scene.divergence).replace(/\s+/g, ' ').slice(0, 80);
                if (rawDiv && rawDiv.length >= 2 && !NO_OP_DIVERGENCE_RE.test(rawDiv)) {
                    const normDiv = rawDiv.toLowerCase().replace(/[，。！？、；：,.!?;:\s]/g, '');
                    const isDup = st.divergenceNotes.some(n =>
                        String(n?.summary || '').toLowerCase().replace(/[，。！？、；：,.!?;:\s]/g, '') === normDiv
                    );
                    if (!isDup) {
                        addedDivId = `div_${typeof d.makeId === 'function' ? d.makeId() : fnv1a32(`${rawDiv}|${noteFloor}|${st.divergenceNotes.length}`)}`;
                        st.divergenceNotes.push({
                            id: addedDivId,
                            floor: noteFloor,
                            order: st.canonCursorOrder,
                            ...(st.approachingArcId ? { arcId: st.approachingArcId } : {}),
                            impact: 'minor',
                            summary: rawDiv,
                        });
                        if (st.divergenceNotes.length > MAX_DIVERGENCE_NOTES) {
                            st.divergenceNotes = st.divergenceNotes.slice(-MAX_DIVERGENCE_NOTES);
                        }
                        st.divergenceScore = Math.min(100, (st.divergenceScore || 0) + 5);
                        planStateChanged = true;
                        d.trace(
                            '典籍分支记录',
                            'info',
                            `已自动记录蝴蝶偏移：${rawDiv}`,
                            { id: addedDivId, floor: noteFloor, score: st.divergenceScore },
                            s.owner,
                            '',
                        );
                    }
                }

                if (autoAdvanced || addedDivId) {
                    const existingCpIdx = st.floorCheckpoints.findLastIndex(c => c.floor === noteFloor);
                    if (existingCpIdx >= 0) {
                        const cp = st.floorCheckpoints[existingCpIdx];
                        if (addedDivId) {
                            cp.divAddedIds = Array.isArray(cp.divAddedIds) ? [...cp.divAddedIds, addedDivId] : [addedDivId];
                        }
                    } else {
                        const cpMsg = ctx.chat?.[noteFloor];
                        st.floorCheckpoints.push({
                            floor: noteFloor,
                            key: cpMsg?.extra?.[KEY]?.cycleKey || '',
                            swipe: cpMsg?.swipe_id ?? 0,
                            canonCursorOrder: prevCursor,
                            cursorSource: prevSource,
                            phase: prevPhase,
                            interludeTurns: st.interludeTurns,
                            turnsSinceLastEvent: st.turnsSinceLastEvent,
                            divergenceScore: prevScore,
                            lastCanonArcId: st.lastCanonArcId,
                            lastCanonOrder: st.lastCanonOrder,
                            approachingArcId: st.approachingArcId,
                            nodeDeltas: [],
                            divAddedIds: addedDivId ? [addedDivId] : [],
                        });
                        if (st.floorCheckpoints.length > MAX_CHECKPOINTS) {
                            st.floorCheckpoints = st.floorCheckpoints.slice(-MAX_CHECKPOINTS);
                        }
                    }
                }
            }

            s.eventPool = accepted;
            s.poolGenerated = true;
            s.eventPoolGenerationTurn = ctx.chat.length;
            s.lorecodexPoolGuideId = s.discussion.guide?.id || null;
            s.poolFocusId = `lorecodex:${st.corpusId}:${subMode}:${st.canonCursorOrder ?? 'u'}`;
            st.lorePoolKey = this.computeLorePoolKey(s);
            st.poolGenTurn = assistantTurns(ctx.chat);
            rememberInspiration(messages);
            s.refillAttempt = null; s.refillStopped = false; s.generationFailure = null; s.error = '';
            d.trace('典籍事件池就绪', 'success', `已生成 ${accepted.length} 个典籍候选（${phaseInfo.label}）。`, {
                count: accepted.length, phase: st.phase, subMode, cursor: st.canonCursorOrder,
                fallbacksUsed: bundle?.meta?.fallbacksUsed || [],
            }, s.owner, '');
            if (planStateChanged) this.emitPlanChanged();
            if (shouldSelect) return this.select(ctx, s, reroll);
            d.save(ctx, s);
            return true;
        } catch (error) {
            if (d.discardObsolete(error, controller.signal, task.kind, s.owner)) return false;
            if (!d.disposed && epoch === d.epoch && d.context().chatMetadata === ctx.chatMetadata && s.lorecodexMode && s.enabled) {
                d.generationFailed(ctx, s, error, task.kind, { reroll, draw });
                d.fail(error);
            }
            return false;
        } finally {
            if (d.fill === task) d.fill = null;
            d.changed();
        }
    }

    async prepareInstant({ refresh = false, draw = true } = {}) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.enabled || !s.lorecodexMode || d.disposed || d.busy || d.fill) return false;
        if (s.lorecodexEpisode) throw new Error('请先结束当前典籍剧情，再投掷卷间即时事件');
        const st = this.ensureState(ctx, s);
        const probe = probeLoreCodex(safeHost());
        if (!probe.ok) throw new Error(probe.reason || '请先在 LoreCodex 绑定原作书库。');

        const count = s.discussion.guide ? 3 : Math.min(5, s.targetCount || 5);
        const controller = new AbortController(), epoch = d.epoch;
        const task = { controller, epoch, owner: s.owner, kind: 'instant', guideId: s.discussion.guide?.id };
        d.fill = task; s.error = ''; d.save(ctx, s);
        try {
            const loading = pendingHeader(s.headerPreset, ctx, controller.signal);
            if (loading) { await loading; controller.signal.throwIfAborted(); }
            const reference = await d.sceneReference(ctx, s, controller.signal, true);
            const { text: mainPromptText, plan } = await d.directorScene(ctx, s, controller.signal, reference);
            // Zero-LLM sample only — NEVER calls askLibrarian, NEVER touches cursor/ledger/divergence!
            const bundle = await this.sample(ctx, s, {
                recentContext: plan.recent.map(m => m.text).join('\n'),
                mainPromptText,
                signal: controller.signal,
            });
            if (!this.current(ctx, s, epoch, controller.signal)) return false;

            const sceneDataMsg = { role: 'user', content: sceneData(ctx, s, mainPromptText, plan) };
            const rulesMsg = {
                role: 'system',
                content: `【卷间即时微火花】生成 ${count} 个瞬时（severity:"flash", duration:1, nodeId:0, danger:false）的小插曲或人物反应。绝不推进原典章节、不触发危机、不改动大势。`,
            };
            const headerText = headerMessages(s.headerPreset, ctx).map(m => m.content).filter(Boolean).join('\n\n');
            const messages = buildPoolMessages(
                bundle,
                { ...s, targetCount: count, headerText, lorecodexState: { ...st, canonEventsAllowed: [] } },
                sceneDataMsg,
                null,
                null,
                rulesMsg,
                { instant: true },
            );
            requestReading(messages, plan);

            const raw = await d.requestPoolAI(ctx, messages, s, controller, '卷间即时生成超时', '卷间即时已取消', 'instant', count);
            if (!this.current(ctx, s, epoch, controller.signal)) return false;
            const parsed = checked(d, controller, () => parseGenerationJSON(readGenerationText(raw), '卷间即时', { events: true }));
            const previous = refresh && draw ? s.pendingEvent?.event : null;
            const candidates = (parsed?.events || []).filter(r => r?.title && r?.content && r.content !== previous?.content)
                .map(r => ({
                    id: d.makeId(),
                    title: String(r.title).trim(),
                    content: String(r.content).trim(),
                    type: typeof r.type === 'string' ? r.type.slice(0, 40) : 'daily',
                    weight: 10,
                    severity: 'flash',
                    duration: 1,
                    instant: true,
                    nodeId: 0,
                    arcId: '',
                    motif: 'slice',
                    status: 'available',
                }));
            if (!candidates.length) throw new GenerationError('invalid-events', '未生成有效的卷间即时事件');
            if (!draw) { d.prepared(s, 'instant'); d.save(ctx, s); return true; }
            const event = choose(candidates, d.rng);
            event.status = 'pending';
            const key = s.pendingEvent?.cycleKey || (d.run?.metadata === ctx.chatMetadata && s.cycles[d.run.cycleKey]?.status === 'pending' ? d.run.cycleKey : null);
            d.discardPending(ctx, s);
            const injection = buildEpisodeInjection({
                episode: { event, turns: 0, duration: 1 },
                subMode: s.lorecodexSubMode || 'semi',
                turns: 0,
                due: true,
                endingHint: '',
            });
            s.pendingEvent = { cycleKey: key, event, confirmed: true, injection, guideId: s.discussion.guide?.id || null };
            if (key && s.cycles[key]) {
                Object.assign(s.cycles[key], { event, injection, guideId: s.discussion.guide?.id || null, lorecodexId: null, majorId: null, progressionId: null, fixedRound: false });
            }
            s.refillStopped = false; s.generationFailure = null; s.error = '';
            d.trace('卷间即时就绪', 'success', '已抽取一个卷间微火花（不推进原典游标）。', { eventId: event.id }, s.owner, '');
            d.save(ctx, s);
            this.emitPlanChanged();
            return true;
        } catch (e) {
            if (d.discardObsolete(e, controller.signal, task.kind, s.owner)) return false;
            if (!d.disposed && epoch === d.epoch && d.context().chatMetadata === ctx.chatMetadata && s.lorecodexMode && s.enabled) {
                d.generationFailed(ctx, s, e, 'instant', { draw });
                d.fail(e);
            }
            return false;
        } finally {
            if (d.fill === task) d.fill = null;
            d.changed();
        }
    }

    select(ctx, s, reroll = false) {
        if ((s.lorecodexEpisode && !reroll) || !s.eventPool.length) return false;
        const st = this.ensureState(ctx, s);
        const event = choose(s.eventPool, this.d.rng);
        if (!event) return false;
        if (reroll && s.lorecodexEpisode) {
            delete s.lastEventTurn;
            this.finishHistory(ctx, s, '已重投');
            this.detach(s);
        }
        s.refillStopped = false; s.generationFailure = null; s.error = '';
        event.status = 'pending';
        s.eventPool = s.eventPool.filter(e => e.id !== event.id);
        s.lorecodexEpisode = {
            id: this.d.makeId(),
            event: { ...event },
            subMode: s.lorecodexSubMode || 'semi',
            phaseAtStart: st.phase,
            turns: 0,
            duration: episodeLength(s, event, s.lorecodexTurns || 5),
        };
        if (event.canonRef?.arcId) {
            const prev = st.nodeStates[event.canonRef.arcId] ? { ...st.nodeStates[event.canonRef.arcId] } : null;
            st.nodeStates[event.canonRef.arcId] = {
                status: 'active',
                order: event.canonRef.order ?? null,
                arcId: event.canonRef.arcId,
                title: String(event.title || '').slice(0, 40),
                updatedFloor: ctx.chat.length,
                episodeId: s.lorecodexEpisode.id,
            };
            this._lastTurnNodeDeltas = [{ key: event.canonRef.arcId, prev }];
        }
        this.d.beginTrack(ctx, s, s.lorecodexEpisode);
        s.pendingEvent = {
            cycleKey: null,
            event,
            lorecodexId: s.lorecodexEpisode.id,
            confirmed: true,
            guideId: s.discussion.guide?.id || null,
            injection: this.injection(event, s, ctx),
        };
        this.d.save(ctx, s);
        this.emitPlanChanged();
        return true;
    }

    injection(event, s, ctx, remind = false) {
        const ep = s.lorecodexEpisode;
        if (!ep) return '';
        const due = ep.turns + 1 >= ep.duration;
        const endingHint = endingPrompt(ep, remind);
        return buildEpisodeInjection({
            episode: { ...ep, event: ep.event || event },
            subMode: ep.subMode || s.lorecodexSubMode || 'semi',
            turns: ep.turns || 0,
            due,
            endingHint,
        });
    }

    detach(s) {
        const id = s.lorecodexEpisode?.id;
        this.d.clear();
        s.lorecodexEpisode = null;
        s.pendingEvent = null;
        for (const cycle of Object.values(s.cycles)) {
            if (id && cycle.lorecodexId === id) {
                cycle.event = null; cycle.injection = ''; cycle.lorecodexId = null;
            }
        }
    }

    clear(ctx, s, reason = '手动结束典籍剧情', discardPool = true) {
        this.finishHistory(ctx, s, reason === '手动结束典籍剧情' ? '已手动结束' : reason === '已切换玩法' ? '已切换玩法' : '已结束');
        this.d.cancelFill();
        this.detach(s);
        if (discardPool) {
            s.eventPool = []; s.poolGenerated = false;
            this.invalidatePool(s);
        }
        s.refillAttempt = null; s.refillStopped = false; s.generationFailure = null; s.error = '';
        this.d.trace('典籍剧情结束', 'info', reason, {}, s.owner, '');
        this.d.save(ctx, s);
        this.emitPlanChanged();
    }

    // --- Three-layer rollback primitives (07 §3.1) ---
    snapshotBeforeTurn(s, floor, key) {
        const st = s.lorecodexState;
        if (!st) return null;
        const arcId = s.lorecodexEpisode?.event?.canonRef?.arcId || '';
        return {
            floor,
            key,
            canonCursorOrder: st.canonCursorOrder,
            cursorSource: st.cursorSource,
            phase: st.phase,
            interludeTurns: st.interludeTurns,
            turnsSinceLastEvent: st.turnsSinceLastEvent,
            divergenceScore: st.divergenceScore,
            lastCanonArcId: st.lastCanonArcId,
            lastCanonOrder: st.lastCanonOrder,
            approachingArcId: st.approachingArcId,
            nodeDelta: arcId ? { key: arcId, prev: st.nodeStates[arcId] ? structuredClone(st.nodeStates[arcId]) : null } : null,
            divAddedIds: [],
        };
    }

    rollbackTurn(ctx, s, snap) {
        if (!snap) return false;
        const st = this.ensureState(ctx, s);
        st.canonCursorOrder = snap.canonCursorOrder;
        st.cursorSource = snap.cursorSource;
        st.phase = normalizePhase(snap.phase);
        st.interludeTurns = snap.interludeTurns;
        st.turnsSinceLastEvent = snap.turnsSinceLastEvent;
        st.divergenceScore = snap.divergenceScore;
        st.lastCanonArcId = snap.lastCanonArcId;
        st.lastCanonOrder = snap.lastCanonOrder;
        st.approachingArcId = snap.approachingArcId;
        if (snap.nodeDelta?.key) {
            if (snap.nodeDelta.prev) st.nodeStates[snap.nodeDelta.key] = snap.nodeDelta.prev;
            else delete st.nodeStates[snap.nodeDelta.key];
        }
        if (Array.isArray(snap.divAddedIds) && snap.divAddedIds.length) {
            const drop = new Set(snap.divAddedIds);
            st.divergenceNotes = st.divergenceNotes.filter(n => !drop.has(n.id));
        }
        st.unlockCache = null;
        this.invalidatePool(s);
        this.d.invalidatePool(s);
        return true;
    }

    recordCheckpoint(ctx, s, floor, key, message, nodeDeltas = [], divAddedIds = []) {
        const st = this.ensureState(ctx, s);
        const swipe = message?.swipe_id ?? 0;
        // Replace existing checkpoint for same floor+key if present.
        const idx = st.floorCheckpoints.findIndex(c => c.floor === floor && c.key === key);
        const cp = {
            floor,
            key,
            swipe,
            canonCursorOrder: st.canonCursorOrder,
            cursorSource: st.cursorSource,
            phase: st.phase,
            interludeTurns: st.interludeTurns,
            turnsSinceLastEvent: st.turnsSinceLastEvent,
            divergenceScore: st.divergenceScore,
            lastCanonArcId: st.lastCanonArcId,
            lastCanonOrder: st.lastCanonOrder,
            approachingArcId: st.approachingArcId,
            nodeDeltas: structuredClone(nodeDeltas),
            divAddedIds: [...divAddedIds],
        };
        if (idx >= 0) st.floorCheckpoints[idx] = cp;
        else st.floorCheckpoints.push(cp);
        if (st.floorCheckpoints.length > MAX_CHECKPOINTS) {
            st.floorCheckpoints = st.floorCheckpoints.slice(-MAX_CHECKPOINTS);
        }
    }

    onFloorProgress(ctx, s, track, floor, key, message, finished) {
        const st = this.ensureState(ctx, s);
        const before = {
            canonCursorOrder: st.canonCursorOrder,
            cursorSource: st.cursorSource,
            phase: st.phase,
            interludeTurns: st.interludeTurns,
            turnsSinceLastEvent: st.turnsSinceLastEvent,
            divergenceScore: st.divergenceScore,
            lastCanonArcId: st.lastCanonArcId,
            lastCanonOrder: st.lastCanonOrder,
            approachingArcId: st.approachingArcId,
        };
        const deltas = [];
        const divAdded = [];
        if (finished && track) {
            this.onEpisodeEnd(ctx, s, track, floor, '已结束', deltas);
        } else if (!track) {
            // Blank interlude turn with >= MIN_PROGRESS_LENGTH
            st.interludeTurns = (st.interludeTurns || 0) + 1;
            st.turnsSinceLastEvent = (st.turnsSinceLastEvent || 0) + 1;
            this.updatePhase(ctx, s);
        }
        const swipe = message?.swipe_id ?? 0;
        const idx = st.floorCheckpoints.findIndex(c => c.floor === floor && c.key === key);
        const cp = {
            floor,
            key,
            swipe,
            ...before,
            nodeDeltas: structuredClone(deltas),
            divAddedIds: [...divAdded],
        };
        if (idx >= 0) st.floorCheckpoints[idx] = cp;
        else st.floorCheckpoints.push(cp);
        if (st.floorCheckpoints.length > MAX_CHECKPOINTS) {
            st.floorCheckpoints = st.floorCheckpoints.slice(-MAX_CHECKPOINTS);
        }
    }

    onEpisodeEnd(ctx, s, track, floor, reason = '已结束', outDeltas = null) {
        const st = this.ensureState(ctx, s);
        const ref = track?.event?.canonRef;
        if (track?.event?.nodeId > 0 && ref?.arcId) {
            const prev = st.nodeStates[ref.arcId] ? structuredClone(st.nodeStates[ref.arcId]) : null;
            st.nodeStates[ref.arcId] = {
                status: 'done',
                order: ref.order ?? null,
                arcId: ref.arcId,
                title: String(track.event.title || '').slice(0, 40),
                updatedFloor: floor,
                episodeId: track.id,
            };
            if (outDeltas) outDeltas.push({ key: ref.arcId, prev });
            // Advance canon cursor strictly monotonically when auto-cursor is on and not sandbox.
            if (s.lorecodexAutoCursor !== false && s.lorecodexSubMode !== 'sandbox' && Number.isFinite(Number(ref.order))) {
                const targetOrder = Number(ref.order);
                if (st.canonCursorOrder === null || targetOrder > st.canonCursorOrder) {
                    const diff = st.canonCursorOrder === null ? 0 : targetOrder - st.canonCursorOrder;
                    const blockedBetween = diff > 1 && [...this._cachedChapters.get(st.corpusId) || []].some(ch => {
                        if (ch.order == null || ch.order <= st.canonCursorOrder || ch.order >= targetOrder) return false;
                        const entry = st.nodeStates[ch.arcId];
                        return !entry || !['done', 'skipped', 'diverged'].includes(entry.status);
                    });
                    if (!blockedBetween) {
                        st.canonCursorOrder = targetOrder;
                        st.cursorSource = 'auto_advance';
                    }
                }
            }
            st.lastCanonArcId = ref.arcId;
            st.lastCanonOrder = ref.order ?? null;
            st.interludeTurns = 0;
            st.turnsSinceLastEvent = 0;
            st.approachingArcId = '';
        } else {
            // Interlude原创事件 (nodeId === 0): NEVER advances canonCursorOrder!
            st.interludeTurns = (st.interludeTurns || 0) + 1;
            st.turnsSinceLastEvent = 0;
        }
        st.unlockCache = null;
        this.updatePhase(ctx, s);
        this.invalidatePool(s);
        this.emitPlanChanged();
    }

    onBlankTurnCompleted(ctx, s, message, floor, key) {
        if (!s?.lorecodexMode || s.lorecodexEpisode) return;
        if (!validFloor(message, true) || progressLength(message) < MIN_PROGRESS_LENGTH) return;
        const st = this.ensureState(ctx, s);
        const beforeCp = {
            floor,
            key,
            swipe: message?.swipe_id ?? 0,
            canonCursorOrder: st.canonCursorOrder,
            cursorSource: st.cursorSource,
            phase: st.phase,
            interludeTurns: st.interludeTurns,
            turnsSinceLastEvent: st.turnsSinceLastEvent,
            divergenceScore: st.divergenceScore,
            lastCanonArcId: st.lastCanonArcId,
            lastCanonOrder: st.lastCanonOrder,
            approachingArcId: st.approachingArcId,
            nodeDeltas: [],
            divAddedIds: [],
        };
        st.interludeTurns = (st.interludeTurns || 0) + 1;
        st.turnsSinceLastEvent = (st.turnsSinceLastEvent || 0) + 1;
        this.updatePhase(ctx, s);
        const idx = st.floorCheckpoints.findIndex(c => c.floor === floor && c.key === key);
        if (idx >= 0) st.floorCheckpoints[idx] = beforeCp;
        else st.floorCheckpoints.push(beforeCp);
        if (st.floorCheckpoints.length > MAX_CHECKPOINTS) {
            st.floorCheckpoints = st.floorCheckpoints.slice(-MAX_CHECKPOINTS);
        }
    }

    // --- Authoritative per-floor lorecodexHistory (07 §2.1 & §3.1) ---
    history(ctx, s) {
        if (Array.isArray(s.eventHistory)) return s.eventHistory;
        return this.rebuildHistory(ctx, s);
    }

    rebuildHistory(ctx, s) {
        const rows = [];
        for (const [floor, message] of (ctx?.chat || []).entries()) {
            if (!message || message.is_user) continue;
            const swipeList = Array.isArray(message.swipe_info) && message.swipe_info.length
                ? message.swipe_info
                : [message];
            const selected = message.swipe_id ?? 0;
            for (let i = 0; i < swipeList.length; i++) {
                const holder = swipeList[i]?.extra?.[KEY]?.lorecodexHistory
                    ? swipeList[i]
                    : (i === selected ? message : null);
                const row = holder?.extra?.[KEY]?.lorecodexHistory;
                const key = holder?.extra?.[KEY]?.cycleKey || message.extra?.[KEY]?.cycleKey;
                if (!row?.id) continue;
                rows.push({
                    ...row,
                    floor,
                    key,
                    swipe: i,
                    hidden: i !== selected,
                });
            }
        }
        s.eventHistory = rows;
        return rows;
    }

    recordHistory(ctx, s, episode, floor, status) {
        const { title, core, content, nodeId = 0, arcId = '', motif = '' } = episode.event;
        const record = { id: episode.id, title, core: core || content, nodeId, arcId, motif, status };
        this.writeHistory(ctx, s, floor, record);
        return record;
    }

    writeHistory(ctx, s, floor, record) {
        const message = ctx.chat[floor];
        if (!message) return;
        const swipe = selectedSwipe(message);
        for (const row of [message, swipe]) {
            if (!row) continue;
            (row.extra ??= {})[KEY] = { ...(row.extra[KEY] || {}), lorecodexHistory: { ...record } };
        }
        const rows = this.history(ctx, s);
        const entry = { ...record, floor, key: message.extra?.[KEY]?.cycleKey, swipe: message.swipe_id };
        const existing = rows.findIndex(item => item.floor === floor && (item.swipe ?? 0) === (entry.swipe ?? 0));
        for (const item of rows) if (item.floor === floor) item.hidden = true;
        if (existing < 0) rows.push(entry);
        else rows[existing] = entry;
    }

    finishHistory(ctx, s, status) {
        const episode = s.lorecodexEpisode;
        if (!episode) return;
        const row = this.history(ctx, s).findLast(item => item.id === episode.id && !item.hidden);
        if (row) row.status = status;
    }

    deleteSwipe(ctx, s, { messageId, swipeId, newSwipeId }) {
        const message = ctx.chat[messageId];
        if (!message || !Number.isInteger(swipeId) || !Number.isInteger(newSwipeId)) return;
        reindexEndings(message, swipeId, newSwipeId);
        if (!s.eventHistory?.length) return;
        s.eventHistory = s.eventHistory.filter(row => {
            if (row.floor !== messageId) return true;
            const page = row.swipe ?? 0;
            if (page === swipeId) return false;
            row.swipe = page > swipeId ? page - 1 : page;
            row.hidden = row.swipe !== newSwipeId;
            return true;
        });
    }

    reconcileAndRollback(ctx, s, reason, messageId, details) {
        const st = this.ensureState(ctx, s);
        if (reason === 'edit') {
            st.unlockCache = null;
            return;
        }
        if (reason === 'swipe') {
            const message = ctx.chat[messageId];
            if (s.eventHistory?.length) {
                for (const row of s.eventHistory) {
                    if (row.floor === messageId) row.hidden = (row.swipe ?? 0) !== (message?.swipe_id ?? 0);
                }
            }
            st.unlockCache = null;
            return;
        }
        if (reason !== 'delete') return;

        // Collect surviving floor positions keyed by cycleKey (supports hidden replies & bulk truncate).
        const newLength = ctx.chat.length;
        const positions = new Map();
        for (const [floor, message] of ctx.chat.entries()) {
            if (!message || message.is_user) continue;
            for (const version of [message, ...(message.swipe_info || [])]) {
                const key = version?.extra?.[KEY]?.cycleKey;
                if (key) positions.set(key, floor);
            }
        }

        // Roll back checkpoints from newest to oldest for any deleted/truncated floor.
        let rolledBack = false;
        while (st.floorCheckpoints.length) {
            const cp = st.floorCheckpoints.at(-1);
            const missingKey = cp.key && !positions.has(cp.key);
            if (cp.floor >= newLength || missingKey) {
                st.floorCheckpoints.pop();
                st.canonCursorOrder = cp.canonCursorOrder;
                st.cursorSource = cp.cursorSource;
                st.phase = normalizePhase(cp.phase);
                st.interludeTurns = cp.interludeTurns;
                st.turnsSinceLastEvent = cp.turnsSinceLastEvent;
                st.divergenceScore = cp.divergenceScore;
                st.lastCanonArcId = cp.lastCanonArcId;
                st.lastCanonOrder = cp.lastCanonOrder;
                st.approachingArcId = cp.approachingArcId;
                if (Array.isArray(cp.nodeDeltas)) {
                    for (const delta of [...cp.nodeDeltas].reverse()) {
                        if (!delta?.key) continue;
                        if (delta.prev) st.nodeStates[delta.key] = delta.prev;
                        else delete st.nodeStates[delta.key];
                    }
                }
                if (Array.isArray(cp.divAddedIds) && cp.divAddedIds.length) {
                    const drop = new Set(cp.divAddedIds);
                    st.divergenceNotes = st.divergenceNotes.filter(n => !drop.has(n.id));
                }
                rolledBack = true;
            } else {
                // Keep floor position synchronized if earlier floors shifted left.
                if (cp.key && positions.has(cp.key)) cp.floor = positions.get(cp.key);
                break;
            }
        }

        // Drop divergenceNotes referencing deleted floors.
        st.divergenceNotes = st.divergenceNotes.filter(n => n.floor < newLength);
        st.lastLibrarianFloor = Math.min(st.lastLibrarianFloor, newLength - 1);
        st.unlockCache = null;
        if (rolledBack) {
            this.invalidatePool(s);
            this.emitPlanChanged();
        }

        // Rebuild history authoritatively from surviving message extras.
        this.rebuildHistory(ctx, s);
    }

    historyMessage(ctx, s) {
        const history = new Map();
        for (const row of this.history(ctx, s)) {
            if (row.hidden) continue;
            history.set(row.id, { ...row, floor: history.get(row.id)?.floor ?? row.floor });
        }
        if (!history.size) return null;
        const rows = [...history.values()].map(({ floor, title, core, status, nodeId }) =>
            [floor + '楼', nodeId > 0 ? '原典' : '卷间', title, core, status].map(oneLine).join('｜'));
        return { role: 'user', content: '【历史事件履历】\n以下为实际生效过的事件和当时的方向，结局以正文为准。\n' + rows.join('\n') };
    }

    async roll(reroll = false) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.lorecodexMode || !s.enabled || d.busy || d.fill) return false;
        if (s.lorecodexEpisode && !reroll) return true;
        if (reroll && s.lorecodexEpisode?.turns === 0 && s.eventPool.length && this.select(ctx, s, true)) return true;
        return this.prepare({ manual: true, draw: true, reroll });
    }

    end() {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.lorecodexMode || d.busy) return false;
        delete s.lastEventTurn;
        this.clear(ctx, s);
        s.discussion.guide = null;
        d.save(ctx, s);
        return true;
    }
}
