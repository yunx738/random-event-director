import { episodeLength } from './major-events.js';
import { reindexEndings } from './event-progress.js';
import { checked } from './ai-output.js';
import { rememberInspiration } from './inspiration.js';
import { choose, KEY, poolPrompt } from './engine.js';
import { GenerationError } from './generation-errors.js';
import { crisisRule, addPlotBrief } from './crises.js';
import { headerMessages, pendingHeader } from './headers.js';
import { reading, requestReading } from './story-text.js';
import { indexed, startIndex, splitBatches, nextBatch, acceptBatch, missingIds, finishIndex, requireIndexTypes, indexMessages, plotNames, castNames } from './story-index.js';
import { parseStoryJSON, storyMaterials, storyMessage, storyPromptKey, sameStoryWindow, hasChapter } from './story-worldbook.js';
import { currentStoryTime, storyTime } from './story-time.js';
import { linked, doupoMaterials, unlocked, progressKey } from './doupo.js';
import { activeBranches, sectionsOf, semanticHits, storyPassages, visibleStoryText } from './story-sections.js';
import { validateStoryVectors, prepareStoryVectors, rankStoryVectors } from './story-vectors.js';

const vectorKey = 'random_event_director_vectors_v1';
const vectorConfig = raw => ({ endpoint:String(raw?.endpoint || '').trim(), apiKey:String(raw?.apiKey || '').trim(),
    model:String(raw?.model || '').trim() });
export const readVectorConfig = ctx => vectorConfig(ctx.extensionSettings?.[vectorKey]);
// A chapter can change without crossing a date boundary, even in a short book.
const usesSceneKey = s => s.storyVectorEnabled || s.storyIndex.materials.some(e => hasChapter(e) || sectionsOf(e).segmented);

export class StoryMode {
    constructor(director) { this.d = director; }
    saveVectorConfig(raw) {
        const d = this.d, ctx = d.context();
        if (d.busy || d.fill || d.discussion?.chatTask) throw new Error('请等当前生成结束后保存向量连接。');
        if (!ctx.extensionSettings) throw new Error('酒馆扩展设置不可用。');
        const config = vectorConfig(raw);
        validateStoryVectors(config);
        ctx.extensionSettings[vectorKey] = config;
        ctx.saveSettingsDebounced();
        d.changed();
    }
    setVectorMode(enabled) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.storyMode || linked(ctx,s)) throw new Error('请在普通黄昏聊天中切换世界书定位。');
        if (d.busy || d.fill || d.discussion?.chatTask) throw new Error('请等当前生成结束后切换世界书定位。');
        if (enabled) validateStoryVectors(readVectorConfig(ctx));
        if (Boolean(s.storyVectorEnabled) === enabled) return;
        s.storyVectorEnabled = enabled;
        this.resetMaterials(s);
        d.save(ctx,s);
    }
    async vectors(ctx, s, index, signal, query, task) {
        if (!s.storyVectorEnabled) return;
        try {
            const config = readVectorConfig(ctx);
            const passages = storyPassages(index.materials);
            if (!passages.length) return;
            const update = (done,total) => {
                if (!task || signal.aborted) return;
                task.vectorProgress = {done,total};
                this.d.changed();
            };
            if (query === undefined) {
                await prepareStoryVectors(config,passages,signal,update);
                this.d.trace('向量索引','success','已准备世界书分片。',{entries:passages.length},s.owner,'');
            } else {
                const ranking = await rankStoryVectors(config,passages,query,signal,update);
                return semanticHits(passages,ranking);
            }
        } catch {
            signal?.throwIfAborted();
            this.d.trace('向量定位','warn','向量服务不可用，本次使用本地定位。请检查连接、模型及跨域设置。',{},s.owner,'');
        } finally {
            if (task) delete task.vectorProgress;
        }
    }
    // Keep only matching passage identities, for the exact reply that used
    // them. Never persist a main request, expand EJS or rerun host hooks.
    pendingBranches = new WeakMap();
    confirmedBranches = new WeakMap();
    observeBranches(run, index, payload) {
        const active = activeBranches(index,payload);
        if (active) this.pendingBranches.set(run,{index,active});
    }
    confirmBranches(run, message) {
        const hit = this.pendingBranches.get(run);
        if (hit) this.confirmedBranches.set(hit.index,{active:hit.active, message, text:message.mes, swipe:message.swipe_id});
    }
    branches(ctx, index) {
        const hit = this.confirmedBranches.get(index);
        if (!hit) return;
        const latest = ctx.chat.findLast(m => m && !m.is_user && !m.is_system);
        if (latest === hit.message && latest.mes === hit.text && latest.swipe_id === hit.swipe) return hit.active;
    }
    current(ctx, s, epoch, signal, allowPaused = false) {
        const d = this.d;
        return !d.disposed && !signal.aborted && d.epoch === epoch && d.context().chatMetadata === ctx.chatMetadata
            && d.state()?.owner === s.owner && (s.enabled || allowPaused) && s.storyMode;
    }
    async buildIndex(ctx, s, task, send) {
        const d = this.d, signal = task.controller.signal;
        const current = () => this.current(ctx, s, task.epoch, signal, true);
        const job = s.storyDraft || await startIndex(ctx, signal);
        const headers = headerMessages(s.headerPreset, ctx, { index: true });
        const headerSize = headers.reduce((size, message) => size + message.content.length, 0);
        if (!s.storyDraft) job.batches = splitBatches(job.entries, headerSize);
        if (!current()) return false;
        s.storyDraft = job;
        const step = async (ids, last, repair = false) => {
            task.repair = repair;
            d.trace('剧情索引', 'info', repair ? '正在补读遗漏或重复的条目' : '正在读取第 ' + (job.done + 1) + ' / ' + job.batches.length + ' 批',
                { entries:ids.length, completed:job.rows.length, total:job.entries.length }, s.owner, '');
            d.changed();
            const raw = await send(indexMessages(job, ids, last, headers), ids.length ? (last ? 'finalIndex' : 'index') : 'indexTypes');
            if (!current() || s.storyDraft !== job) return false;
            checked(d, task.controller, () => {
                acceptBatch(job, ids, parseStoryJSON(raw), last);
                if (!repair) job.done++;
                // Keep valid rows for a manual retry, and attach the original reply to format errors.
                d.save(ctx, s);
                if (last) requireIndexTypes(job);
            });
            return true;
        };
        if (job.done === job.batches.length && (!job.storyMode || !job.characterMode || !job.creativeMode)) {
            if (!await step([], true, true)) return false;
        }
        while (job.done < job.batches.length) {
            const ids = nextBatch(job, headers);
            if (!await step(ids, job.done === job.batches.length - 1)) return false;
        }
        // One targeted pass only. Further gaps wait for an explicit retry.
        const missing = new Set(missingIds(job));
        if (missing.size) {
            const groups = splitBatches(job.entries.filter(e => missing.has(e.i)), headerSize);
            for (let i = 0; i < groups.length; i++)
                if (!await step(nextBatch(job,headers,groups,i), false, true)) return false;
        }
        if (!current()) return false;
        const index = finishIndex(job);
        await this.vectors(ctx,s,index,signal,undefined,task);
        if (!current() || s.storyDraft !== job) return false;
        s.storyIndex = index;
        delete s.storyDraft;
        s.storyDate = ''; this.resetMaterials(s);
        d.trace('剧情索引就绪','success','全部条目已核对，已保存卡内世界书索引。',
            { entries:index.total, usable:index.materials.length, batches:job.batches.length, storyMode:index.storyMode, characterMode:index.characterMode },s.owner,'');
        d.save(ctx,s);
        return true;
    }
    resetMaterials(s) {
        this.d.invalidatePool(s);
        s.storyReferenceKey = ''; s.storyPoolReferenceKey = ''; s.storyReferenceLabel = ''; s.storyPoolDate = '';
    }
    configure(field, value) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        const options = { storyMode: plotNames, characterMode: castNames }[field];
        if (!indexed(s?.storyIndex) || !s.storyMode || linked(ctx,s) || !options || !Object.hasOwn(options, value)) return false;
        if (d.fill || d.busy || d.discussion?.chatTask) return false;
        s.storyIndex[field] = value;
        this.resetMaterials(s);
        d.save(ctx,s);
        return true;
    }
    async materials(ctx, s, signal, suppliedPrompt = '', plan = null) {
        if (linked(ctx,s)) {
            const m = await doupoMaterials(ctx,s,signal);
            return {role:'user',content:JSON.stringify({斗破设定:m.setting,说明:'资料可能描述其他时期。结合本局正文，只使用当前成立的设定。'})};
        }
        if (!indexed(s.storyIndex)) throw new Error('请手动读取世界书，建立完整剧情索引');
        const index = s.storyIndex;
        const entries = index.materials;
        signal?.throwIfAborted();
        const time = currentStoryTime(ctx);
        const dated = storyMaterials(entries, time);
        const recent = (plan || reading(ctx, s)).recent.map(m => m.text).join('\n');
        // The host preview is assembled once in sceneReference, shared with
        // the final request. An empty preview is a valid local-only fallback.
        const prompt = visibleStoryText(suppliedPrompt);
        const query = visibleStoryText(recent.slice(-1500));
        const semantic = query.trim() ? await this.vectors(ctx,s,index,signal,query,
            this.d.fill?.controller.signal === signal ? this.d.fill : null) : undefined;
        signal?.throwIfAborted();
        const message = storyMessage(entries, index, time, dated, prompt, recent, [], semantic, this.branches(ctx,index));
        const data = JSON.parse(message.content);
        s.storyDate = time?.text || '';
        const passages = usesSceneKey(s);
        s.storyReferenceKey = passages ? 'passages:' + storyPromptKey(JSON.stringify([s.storyDate.slice(0,10),data.current_chapter,data.worldbook])) : dated.length ? 'date:' + time.text
            : data.positioning_source + ':' + s.storyDate + ':' + storyPromptKey(prompt || recent);
        s.storyReferenceLabel = dated.length ? time.text : prompt ? '当前提示词剧情' : '近期正文与通用设定';
        if (passages) s.storyReferenceLabel += semantic?.size ? ' · 向量辅助' : ' · 本地定位';
        this.d.trace('剧情资料读取', 'success', '本次定位依据：' + s.storyReferenceLabel,
            { storyTime: s.storyDate || null, storyTimeSource: time?.floor, source: data.positioning_source, totalEntries: entries.length,
                selectedEntries: data.worldbook.length, characters: message.content.length }, s.owner, '');
        return message;
    }
    dedupeMaterials(message, reference, state) {
        if (!reference) return message;
        const data = JSON.parse(message.content);
        if (!Array.isArray(data.worldbook)) return message;
        const normalize = text => text.trim().replace(/\s+/g, ' ');
        const context = normalize(reference);
        const compact = context.replace(/\s/g,'');
        let removed = 0;
        for (const entry of data.worldbook) {
            if (typeof entry.content !== 'string') continue;
            // Preview may include the active chapter but omit the book's
            // introduction. Reuse matching passages independently.
            if (entry.source_ranges?.length) {
                const source = state.storyIndex?.materials.find(e => e.i === entry.id);
                if (source) {
                    const offsets = new Set(entry.source_ranges.map(([start]) => start));
                    const parts = sectionsOf(source).parts.filter(p => offsets.has(p.start));
                    if (parts.length && parts.map(p => p.text).join('\n') === entry.content) {
                        const keep = parts.filter(p => {
                            const text = p.text.replace(/\s+/g,'');
                            if (text.length < 24 || !compact.includes(text)) return true;
                            removed += p.text.length;
                            return false;
                        });
                        if (keep.length) entry.content = keep.map(p => p.text).join('\n');
                        else delete entry.content;
                        continue;
                    }
                }
            }
            const content = normalize(entry.content);
            if (content.length < 24 || !context.includes(content)) continue;
            removed += entry.content.length;
            delete entry.content;
        }
        if (!removed) return message;
        this.d.trace('世界书去重', 'info', '已保留索引条目的定位与限制，复用预览中已有的正文。',
            { worldbookFilteredChars: removed }, state.owner, '');
        return { ...message, content: JSON.stringify(data) };
    }
    prepare(options = {}) {
        const { manual = false, rebuild = false, reroll = false, draw = !manual || reroll } = options;
        const key = rebuild ? 'index' : reroll ? 'story-reroll' : draw ? 'story-roll' : 'story-pool';
        return this.d.preparations.run(key, () => this.prepareStory({ ...options, draw, reroll }), manual);
    }
    async prepareStory({ replace = false, manual = false, rebuild = false, indexOnly = false, reroll, draw, avoid }) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s || !s.enabled && !indexOnly || !s.storyMode || d.disposed || d.busy || d.fill) return false;
        // First full-worldbook reading always requires an explicit read/rebuild action.
        const collab = linked(ctx,s);
        if (!collab && !indexed(s.storyIndex) && !rebuild) {
            if (manual) d.requestStoryReading?.();
            d.trace('剧情索引等待', 'skip', '首次使用需手动点击读取世界书，未发送副AI请求。', {}, s.owner, '');
            return false;
        }
        if (!manual && s.storyHalted) return false;
        if (draw && manual) s.storyHalted = false;
        if (s.storyEpisode) {
            if (rebuild) throw new Error('请先结束当前剧情，再重建索引');
            // Manual refresh replaces candidates only. Only a reroll replaces the active episode.
            if (!manual || (!replace && !reroll) || indexOnly) return false;
        }
        if (!manual && (d.refillBlocked(s, 'story') || s.storyManual)) return false;
        const shouldSelect = draw && (!s.storyEpisode || reroll);
        if ((s.storyPoolGuideId || null) !== (s.discussion.guide?.id || null)) replace = true;
        const count = s.discussion.guide ? 3 : s.targetCount;
        const time = currentStoryTime(ctx);
        const poolTime = storyTime(s.storyPoolDate || s.storyPoolReferenceKey?.slice(5));
        // A regenerated reply changes the prose fingerprint even if the source
        // window is unchanged. A normal draw must still use the visible pool.
        if (!collab && !replace && !rebuild && !indexOnly && !reroll && s.storyReplayTurn === ctx.chat.length &&
            s.poolGenerated && s.eventPool.length && !usesSceneKey(s) &&
            (s.storyPoolDate || '') === (time?.text || '')) {
            return !shouldSelect || this.select(ctx, s, false);
        }
        if (!collab && !replace && !rebuild && time && poolTime && s.storyPoolReferenceKey?.startsWith('date:') &&
            s.poolGenerated && s.eventPool.length && indexed(s.storyIndex) && !usesSceneKey(s) && sameStoryWindow(s.storyIndex.materials, poolTime, time)) {
            d.trace('剧情事件池复用', 'info', '适用剧情资料未变化，继续使用已有候选。', { count: s.eventPool.length }, s.owner, '');
            return !shouldSelect || this.select(ctx, s, reroll);
        }

        const controller = new AbortController(), epoch = d.epoch;
        const task = { controller, epoch, owner: s.owner, kind: rebuild ? 'story-index' : 'story',
            guideId: indexOnly ? null : s.discussion.guide?.id, reroll };
        d.fill = task; s.error = ''; d.save(ctx, s);
        const checkReroll = () => {
            if (reroll && d.busy) throw new GenerationError('context-changed', '主聊天正在生成，已保留当前剧情，请稍后重投。');
        };
        const send = async (messages, kind = 'story') => {
            controller.signal.throwIfAborted();
            if (!this.current(ctx, s, epoch, controller.signal, indexOnly)) throw new Error('剧情准备已取消');
            return d.requestPoolAI(ctx, messages, s, controller, '剧情准备超时', '剧情准备已取消', kind, count);
        };
        try {
            const loading = (!indexOnly || !collab) && pendingHeader(s.headerPreset, ctx, controller.signal);
            if (loading) { await loading; controller.signal.throwIfAborted(); }
            if (collab) {
                const m = await doupoMaterials(ctx,s,controller.signal);
                if (!this.current(ctx,s,epoch,controller.signal,indexOnly)) return false;
                if (indexOnly) return true;
                checkReroll();
                if (!replace && s.storyPoolReferenceKey === m.key && s.eventPool.length && (!shouldSelect || this.select(ctx,s,reroll))) return true;
                const allowed = await unlocked(m, messages => send(messages,'unlock'), parse => checked(d,controller,parse));
                const allowedIds = new Set(allowed.map(x => x.id));
                const reference = await d.sceneReference(ctx, s, controller.signal, true);
                const {text, plan} = await d.directorScene(ctx, s, controller.signal, reference);
                const messages = poolPrompt(ctx,s,count,text,plan);
                requestReading(messages, plan);
                const history = this.historyMessage(ctx, s);
                if (history) messages.push(history);
                const sources = allowed.map(x => ({ ...x, 原著参考: m.plots.get(x.id)?.slice(0,2400) }));
                addPlotBrief(messages, s.discussion.guide);
                messages.push({role:'user',content:JSON.stringify({已解锁节点:sources,设定:m.setting})},
                    {role:'system',content:'斗破联动：已解锁仅表示可选。每项最多取一个已解锁节点的当前一步，允许整池留在眼前的交谈、准备或余波中。每项增加整数 nodeId。原著结局不可直接写成已发生。若无合适节点，以 nodeId 0 写本局眼前原创的小目标、打听消息或准备资源，不引入任何原著节点或跳过前置。不得把准备写成已经取得物品或完成门槛。沿用所选导演预设的风格，输出 events 数组。'});
                const rule = crisisRule(messages, s, d.rng, [], avoid, count);
                const raw = await send(messages, 'doupo');
                const events = d.readEvents(controller,raw,count,messages,s,{...rule, allowedNodes:allowedIds, excluded: new Set(avoid ? [avoid.content] : [])});
                for (const e of events) delete e.castNote;
                if (!this.current(ctx,s,epoch,controller.signal)) return false;
                if (progressKey(ctx,s) !== m.key) throw new GenerationError('context-changed', '本局正文已变化，请重新核对剧情前置');
                checkReroll();

                s.storyPoolReferenceKey = m.key; s.storyReferenceLabel = '斗破 · 本局剧情'; s.storyPoolDate = '';
                s.doupoAllowed = [...allowedIds];
                s.poolScene = events.scene ?? null; s.eventPool = events; s.poolGenerated = true; s.eventPoolGenerationTurn = ctx.chat.length;
                rememberInspiration(messages);
                s.generationFailure = null; s.refillStopped = false;
                d.trace('斗破前置核对','info',`就近核对 ${m.nearby.length} 个节点，放行 ${allowed.length} 个。`,{},s.owner,'');
                return this.commitPool(ctx, s, shouldSelect, reroll);
            }
            if (rebuild && !await this.buildIndex(ctx,s,task,send)) return false;
            if (indexOnly) { s.refillStopped = false; s.generationFailure = null; d.save(ctx, s); return true; }
            task.kind = 'story'; d.changed();
            const messages = await d.poolMessages(ctx, s, count, controller.signal);
            if (!this.current(ctx, s, epoch, controller.signal)) return false;
            const referenceTime = storyTime(s.storyDate);
            const referenceKey = s.storyReferenceKey, referenceLabel = s.storyReferenceLabel;
            checkReroll();
            if (!replace && s.poolGenerated && s.eventPool.length && s.storyPoolReferenceKey === referenceKey) {
                return !shouldSelect || this.select(ctx, s, reroll);
            }
            addPlotBrief(messages, s.discussion.guide);
            const rule = crisisRule(messages, s, d.rng, [], avoid, count);
            const response = await send(messages);
            const events = d.readEvents(controller, response, count, messages, s, {
                ...rule, excluded: new Set(avoid ? [avoid.content] : []),
            });
            for (const event of events) {
                if (s.storyIndex?.characterMode === 'fixed') delete event.castNote;
            }
            if (!this.current(ctx, s, epoch, controller.signal)) return false;
            const liveTime = currentStoryTime(ctx);
            if (!sameStoryWindow(s.storyIndex.materials, referenceTime, liveTime)) throw new GenerationError('context-changed', '准备期间正文日期已改变，请重新投掷');
            checkReroll();
            s.storyDate = liveTime?.text || ''; s.storyPoolDate = s.storyDate;
            s.storyPoolReferenceKey = referenceKey.startsWith('date:') ? 'date:' + s.storyDate : referenceKey;
            s.storyReferenceKey = s.storyPoolReferenceKey;
            s.storyReferenceLabel = referenceKey.startsWith('date:') ? s.storyDate : referenceLabel;
            s.poolScene = events.scene ?? null; s.eventPool = events; s.poolGenerated = true;
            rememberInspiration(messages);
            s.eventPoolGenerationTurn = ctx.chat.length; s.poolFocusId = `story:${referenceKey}`;
            s.refillStopped = false; s.generationFailure = null; s.error = '';

            d.trace('剧情事件池就绪', 'success', '已根据' + referenceLabel + '生成剧情池。', { storyTime: s.storyDate || null, source: referenceLabel, count: events.length }, s.owner, '');
            return this.commitPool(ctx, s, shouldSelect, reroll);
        } catch (error) {
            if (d.discardObsolete(error, controller.signal, task.kind, s.owner)) return false;
            if (!d.disposed && epoch === d.epoch && d.context().chatMetadata === ctx.chatMetadata && s.storyMode && (s.enabled || indexOnly)) {
                d.generationFailed(ctx, s, error, task.kind, { reroll, draw });
                d.fail(error);
            }
            return false;
        } finally { if (d.fill === task) d.fill = null; d.changed(); }
    }
    commitPool(ctx, s, draw, reroll) {
        delete s.storyReplayTurn;
        s.storyPoolGuideId = s.discussion.guide?.id || null;
        s.nextStoryPool = !!s.storyEpisode && !draw;
        s.refillAttempt = null;
        if (draw) return this.select(ctx, s, reroll);
        this.d.save(ctx, s);
        return true;
    }
    select(ctx, s, reroll = false) {
        if ((s.storyEpisode && !reroll) || !s.eventPool.length) return false;
        if (linked(ctx,s)) {
            if (progressKey(ctx,s) !== s.storyPoolReferenceKey || !Array.isArray(s.doupoAllowed)) return false;
            const candidates = s.eventPool.filter(e => e.doupoNode === 0 || s.doupoAllowed.includes(e.doupoNode));
            if (!candidates.length) return false;
            s.eventPool = candidates;
        }
        const event = choose(s.eventPool, this.d.rng);
        if (reroll && s.storyEpisode) {
            delete s.lastEventTurn;
            this.finishHistory(ctx, s, '已重投');
            this.detach(s);
        }
        s.nextStoryPool = false;
        s.refillStopped = false; s.generationFailure = null; s.error = '';
        event.status = 'pending'; s.eventPool = s.eventPool.filter(e => e.id !== event.id);
        s.storyEpisode = { id: this.d.makeId(), event: { ...event }, date: s.storyPoolDate,
            reference: s.storyReferenceLabel, source: s.storyPoolReferenceKey, turns: 0,
            duration: episodeLength(s, event, linked(ctx, s) ? s.doupoTurns : s.storyTurns) };
        this.d.beginTrack(ctx, s, s.storyEpisode);
        s.pendingEvent = { cycleKey: null, event, storyId: s.storyEpisode.id, confirmed: true,
            guideId: s.discussion.guide?.id || null, injection: this.d.eventInjection(event, s, ctx) };
        this.d.save(ctx, s); return true;
    }
    detach(s) {
        const id = s.storyEpisode?.id;
        this.d.clear();
        s.storyEpisode = null; s.pendingEvent = null;
        // Clear stored injections so a later retry cannot leak a discarded direction.
        for (const cycle of Object.values(s.cycles)) if (id && cycle.storyId === id) { cycle.event = null; cycle.injection = ''; cycle.storyId = null; }
    }
    clear(ctx, s, reason = '手动结束剧情', discardPool = true) {
        this.finishHistory(ctx, s, reason === '手动结束剧情' ? '已手动结束' : '已结束');
        this.d.cancelFill(); this.detach(s);
        if (discardPool) { s.eventPool = []; s.poolGenerated = false; s.storyPoolGuideId = null; }
        s.nextStoryPool = false;
        s.refillAttempt = null; s.refillStopped = false; s.generationFailure = null; s.error = '';
        this.d.trace('剧情引导结束', 'info', reason, { storyTime: s.storyDate }, s.owner, ''); this.d.save(ctx, s);
    }
    history(ctx, s) {
        if (Array.isArray(s.eventHistory)) return s.eventHistory;
        // Migrate legacy message extras only when history is actually used.
        const rows = [];
        for (const [floor, message] of ctx.chat.entries()) {
            const marker = message?.extra?.[KEY], row = marker?.storyHistory;
            if (!row?.id || message.is_user) continue;
            const { id, title, core, source, status } = row;
            rows.push({ id, title, core, source, status, floor, key: marker.cycleKey, swipe: message.swipe_id });
        }
        s.eventHistory = rows;
        return rows;
    }
    recordHistory(ctx, s, episode, floor, status) {
        const { title, core, content } = episode.event;
        const record = { id: episode.id, title, core: core || content,
            source: episode.event.doupoNode || episode.source || episode.reference, status };
        this.writeHistory(ctx, s, floor, record);
        return record;
    }
    writeHistory(ctx, s, floor, record) {
        const message = ctx.chat[floor];
        const rows = this.history(ctx, s);
        const row = { ...record, floor, key: message?.extra?.[KEY]?.cycleKey, swipe: message?.swipe_id };
        const existing = rows.findIndex(item => item.floor === floor && (item.swipe ?? 0) === (row.swipe ?? 0));
        for (const item of rows) if (item.floor === floor) item.hidden = true;
        if (existing < 0) rows.push(row);
        else rows[existing] = row;
    }
    finishHistory(ctx, s, status) {
        const episode = s.storyEpisode;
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
    reconcileHistory(ctx, s, reason, id) {
        if (!s.eventHistory?.length) return;
        if (reason === 'swipe') {
            const message = ctx.chat[id];
            for (const row of s.eventHistory) {
                if (row.floor === id) row.hidden = (row.swipe ?? 0) !== (message?.swipe_id ?? 0);
            }
            return;
        }
        // Hidden replies remain real floors. Track their own keys, including
        // unselected versions, instead of assuming is_system means deleted.
        const positions = new Map();
        for (const [floor, message] of ctx.chat.entries()) {
            if (message.is_user) continue;
            for (const version of [message, ...(message.swipe_info || [])]) {
                const key = version?.extra?.[KEY]?.cycleKey;
                if (key) positions.set(key, floor);
            }
        }
        s.eventHistory = s.eventHistory.filter(row => {
            if (!row.key) return ctx.chat[row.floor]?.extra?.[KEY]?.storyHistory?.id === row.id;
            if (!positions.has(row.key)) return false;
            row.floor = positions.get(row.key);
            return true;
        });
    }
    historyMessage(ctx, s) {
        const history = new Map();
        for (const row of this.history(ctx, s)) {
            if (row.hidden) continue;
            history.set(row.id, { ...row, floor: history.get(row.id)?.floor ?? row.floor });
        }
        if (!history.size) return null;
        const oneLine = value => String(value || '').replace(/\s+/g, ' ').replace(/｜/g, '∣').trim();
        const rows = [...history.values()].map(({ floor, title, core, status }) =>
            [floor + '楼', title, core, status].map(oneLine).join('｜'));
        return { role:'user', content:'【历史事件履历】\n以下只记录曾经注入的方向。已结束、手动结束或重投仅说明引导状态，不保证人物接受或事情完成。以近期正文核实后果，避免重演。\n' + rows.join('\n') };
    }
    async roll(reroll = false) {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.storyMode || !s.enabled || d.busy || d.fill) return false;
        s.storyHalted = false;
        if (s.storyEpisode && !reroll) return true;
        if (reroll && s.storyEpisode?.turns === 0 && s.eventPool.length &&
            this.select(ctx, s, true)) return true;
        return this.prepare({ manual: true, draw: true, reroll });
    }
    end() {
        const d = this.d, ctx = d.context(), s = d.state(ctx);
        if (!s?.storyMode || d.busy) return false;
        delete s.lastEventTurn;
        this.clear(ctx, s); s.storyHalted = true; s.discussion.guide = null; d.save(ctx, s); return true;
    }
}
