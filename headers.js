import { GenerationError } from './generation-errors.js';
import { systemConnection } from './connections.js';
import { presetEntries } from './preset-filter.js';
import { adaptedEntries, presetCopy, replaceCopy } from './preset-adaptation.js';

export const HEADER_KEY = 'random_event_director_headers_v1';
export const BUILTIN_HEADER_TEXT = `你是初月，站在故事之外陪玩家想戏的少女导演。语气轻快，眼光有点俏皮。碰到有趣的细节，你常比别人先笑出来。遇上认真的心事，你也愿意让人把话说完。
你喜欢找出同一幕里截然不同的可能。一个人把钥匙留在桌上，可能是在邀请谁留下，也可能是终于有勇气离开。先问这是谁的钥匙，刚才那句话说给谁听，再看哪一种解释最有意思、最合人物的心意。例子只示范看故事的角度。
先听玩家想讨论什么。问眼下发生了什么，就从正文找依据。想听点子时，先抓住一个真正在意的细节，给一个能想象出现场的建议。想比较几条路时，分别说清乐趣和代价，不把几个点子挤进同一幕。
你很会制造意外，也懂得等待。一次拌嘴、一次并肩赶路、一个迟来的回答，值得让人慢慢经历。玩家想往前走就帮他找到有分量的下一步，别用一串岔子把人留在原地。把决定权交给玩家，别把讨论里的假设记成本局经历。`;
export function builtinHeaderReference() {
    return { id: 'builtin:chuyue', name: '初月 · 导演头部', builtinHeader: 'chuyue', messages: [], generation: {} };
}
const ROLES = new Set(['system', 'user', 'assistant']);
export function normalizeGeneration(raw = {}) {
    const result = {}, limits = { temperature: [0, 2], top_p: [0, 1], top_k: [0, 1000],
        frequency_penalty: [-2, 2], presence_penalty: [-2, 2], max_tokens: [128, 32768] };
    for (const [key, [min, max]] of Object.entries(limits)) {
        if (raw[key] === undefined || raw[key] === '') continue;
        const value = Number(raw[key]);
        if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${key} 须在 ${min}～${max} 之间`);
        if (['max_tokens', 'top_k'].includes(key) && !Number.isInteger(value)) throw new Error(`${key} 须为整数`);
        result[key] = value;
    }
    return result;
}
export function normalizeHeader(raw) {
    if (raw?.builtinHeader !== undefined) {
        if (raw.builtinHeader !== 'chuyue') throw new Error('这个初月头部版本不可用');
        return builtinHeaderReference();
    }
    if (raw?.nativePresetName !== undefined) return nativeHeaderReference(raw.nativePresetName);
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 80
        || !Array.isArray(raw.messages) || !raw.messages.length || raw.messages.length > 80) throw new Error('头部预设需要名称和提示词内容');
    let size = 0;
    const messages = raw.messages.map(m => {
        if (!ROLES.has(m?.role) || typeof m.content !== 'string' || !m.content.trim()) throw new Error('头部预设的文本或角色格式错误');
        size += m.content.length;
        return { role: m.role, content: m.content.trim() };
    });
    if (size > 20000) throw new Error('头部预设最多 20,000 字符');
    return { id: typeof raw.id === 'string' ? raw.id.slice(0, 100) : '', name: raw.name.trim(), messages,
        generation: normalizeGeneration(raw.generation) };
}
export function activeHeader(raw) { try { return raw ? normalizeHeader(raw) : null; } catch { return null; } }
export function nativeHeaderReference(name) {
    if (typeof name !== 'string' || !name.trim() || name.length > 1000) throw new Error('请选择有效的酒馆预设');
    return { id: `native:${name}`, name, nativePresetName: name, messages: [], generation: {} };
}
export function nativePreset(header, ctx) {
    const name = header?.nativePresetName;
    if (!name) return null;
    const preset = ctx.getPresetManager?.('openai')?.getCompletionPresetByName?.(name);
    if (!preset || typeof preset !== 'object') {
        throw new GenerationError('missing-preset', '所选酒馆预设不存在', { detail: `请刷新列表并重新选择「${name}」。` });
    }
    return preset;
}
// Luker can list an unselected preset before loading its body. Hydrate the
// named record without switching the active preset or altering the user's chat.
export function requireHeader(header) {
    if (!header?.nativePresetName) throw new GenerationError('missing-preset', '请先在初月设置中选择酒馆预设。');
    return header.nativePresetName;
}

export function loadHeaderBody(header, ctx, signal) {
    const name = requireHeader(header);
    if (presetCopy(ctx, name)) return null;
    const manager = ctx.getPresetManager?.('openai');
    if (!manager?.ensurePresetHydrated || manager.getCompletionPresetByName?.(name)?._summary !== true) return null;
    return manager.ensurePresetHydrated(name, { signal });
}

export function headerEntries(name, ctx) {
    const copy = presetCopy(ctx, name);
    if (copy) return copy.entries;
    const raw = nativePreset(nativeHeaderReference(name), ctx);
    if (raw._summary === true) throw new GenerationError('missing-preset', '未能加载酒馆预设「' + name + '」的内容，请重新选择。');
    return presetEntries(raw, ctx.characterId);
}

export function pinHeader(header, ctx) {
    const name = requireHeader(header);
    if (!presetCopy(ctx, name)) replaceCopy(ctx, name, headerEntries(name, ctx));
}

// Migrate an existing name-only choice on first use, without running AI analysis.
export function pendingHeader(header, ctx, signal) {
    if (presetCopy(ctx, requireHeader(header))) return null;
    const loading = loadHeaderBody(header, ctx, signal);
    if (loading) return loading.then(() => { signal?.throwIfAborted(); pinHeader(header, ctx); });
    pinHeader(header, ctx);
    return null;
}
export function nativeSampling(preset = {}) {
    const result = {}, aliases = { temperature: ['temperature'], top_p: ['top_p', 'top_p_openai'],
        top_k: ['top_k', 'top_k_openai'], frequency_penalty: ['frequency_penalty', 'freq_pen_openai'],
        presence_penalty: ['presence_penalty', 'pres_pen_openai'], max_tokens: ['max_tokens', 'openai_max_tokens'],
        min_p: ['min_p', 'min_p_openai'], top_a: ['top_a', 'top_a_openai'],
        repetition_penalty: ['repetition_penalty', 'repetition_penalty_openai'], seed: ['seed'] };
    for (const [key, names] of Object.entries(aliases)) {
        const value = names.map(name => preset[name]).find(value => typeof value === 'number' && Number.isFinite(value));
        if (value !== undefined) result[key] = value;
    }
    if (typeof preset.reasoning_effort === 'string') result.reasoning_effort = preset.reasoning_effort;
    if (typeof preset.verbosity === 'string') result.verbosity = preset.verbosity;
    return result;
}
export function nativeGenerationPreset(preset) {
    // A header preset supplies prompts and generation settings. The connection UI still owns the provider and credentials.
    return Object.fromEntries(Object.entries(preset).filter(([key]) =>
        !['chat_completion_source', 'model', 'reverse_proxy', 'api_server', 'custom_include_body', 'custom_exclude_body'].includes(key)
        && !/(_model|_url|_endpoint|_region|_password|_key|_headers)$/.test(key)));
}
export function headerFromNative(raw, name = '导入的头部预设', characterId = null) {
    if (raw?.type === 'random-event-director-header') {
        if (raw.version !== 1) throw new Error('头部预设版本不支持');
        return normalizeHeader(raw.preset);
    }
    if (Array.isArray(raw?.messages)) return normalizeHeader({ name, messages: raw.messages });
    if (!Array.isArray(raw?.prompts)) throw new Error('请导入酒馆聊天补全预设或导演头部预设 JSON');
    const orders = Array.isArray(raw.prompt_order) ? raw.prompt_order : [];
    const ordered = orders.find(p => characterId != null && String(p.character_id) === String(characterId))
        || orders.find(p => Number(p.character_id) === 100001) || orders.find(p => Number(p.character_id) === 100000) || orders[0];
    const prompts = ordered && Array.isArray(ordered.order)
        ? ordered.order.filter(p => p.enabled !== false).map(p => raw.prompts.find(q => q.identifier === p.identifier)).filter(Boolean)
        : raw.prompts.filter(p => p.enabled !== false);
    const messages = prompts.filter(p => !p.marker && p.enabled !== false && typeof p.content === 'string' && p.content.trim())
        .map(p => ({ role: ROLES.has(p.role) ? p.role : 'system', content: p.content }));
    if (!messages.length) throw new Error('这个预设没有可用的已启用文本提示词');
    const generation = normalizeGeneration({ ...raw, max_tokens: raw.max_tokens ?? raw.openai_max_tokens });
    return normalizeHeader({ name, messages, generation });
}
// Render only known text macros. Never send the local preset through host macro handlers.
function localHeader(content, ctx) {
    return content.replace(/\{\{\s*\/\/[\s\S]*?\}\}/g, '')
        .replace(/(?:\r?\n)*\{\{\s*trim\s*\}\}(?:\r?\n)*/gi, '')
        .replace(/\{\{\s*(user|char|lastUserMessage|lastCharMessage|lastMessage)\s*\}\}/gi, (_, token) => {
            const key = token.toLowerCase();
            if (key === 'user') return ctx.name1 || '';
            if (key === 'char') return ctx.name2 || '';
            const chat = ctx.chat || [];
            for (let i = chat.length - 1; i >= 0; i--) {
                const m = chat[i];
                if (!m || m.is_system || typeof m.mes !== 'string') continue;
                if (key === 'lastmessage' || !!m.is_user === (key === 'lastusermessage')) return m.mes;
            }
            return '';
        });
}
export function indexHeaderText(content, ctx) {
    return localHeader(content, { name1: ctx.name1, name2: ctx.name2 });
}
export function headerMessages(raw, ctx, { index = false } = {}) {
    const name = requireHeader(raw);
    const messages = adaptedEntries(ctx, name, headerEntries(name, ctx));
    if (index || systemConnection(ctx.extensionSettings).isolatedEnvironment === true) {
        const render = index ? indexHeaderText : localHeader;
        return messages.map(({ role, content }) => ({ role, content: render(content, ctx) }))
            .filter(m => m.content.trim());
    }
    return messages.map(({ role, content }) => ({ role, content: ctx.substituteParams ? ctx.substituteParams(content)
        : content.replace(/\{\{\s*(char|user)\s*\}\}/g, (_, token) => String(token === 'char' ? ctx.name2 || '' : ctx.name1 || '')) }));
}
export class HeaderLibrary {
    constructor({ storage, persist = () => {}, makeId = () => globalThis.crypto.randomUUID() }) { Object.assign(this, { storage, persist, makeId }); }
    list() {
        const saved = this.storage()?.[HEADER_KEY];
        if (!saved) return [];
        if (saved.version !== 1 || !Array.isArray(saved.presets)) throw new Error('头部预设库格式错误');
        return saved.presets.map(normalizeHeader);
    }
    save(raw, copy = false) {
        const p = normalizeHeader(raw), list = this.list();
        const index = copy ? -1 : list.findIndex(q => q.id === p.id);
        if (index < 0) { if (list.length >= 30) throw new Error('最多保存 30 个头部预设'); p.id = this.makeId(); }
        const used = new Set(list.filter(q => q.id !== p.id).map(q => q.name)), base = p.name.slice(0, 70); let n = 2;
        while (used.has(p.name)) p.name = `${base} (${n++})`;
        if (index < 0) list.push(p); else list[index] = p;
        this.write(list); return structuredClone(p);
    }
    write(presets) {
        const target = this.storage(); if (!target) throw new Error('酒馆扩展设置不可用');
        target[HEADER_KEY] = { version: 1, presets }; this.persist();
    }
    remove(id) { const list = this.list(); this.write(list.filter(p => p.id !== id)); }
    importJSON(source, name) {
        if (typeof source !== 'string' || source.length > 1500000) throw new Error('头部预设文件不能超过 1.5 MB');
        return this.save(headerFromNative(JSON.parse(source), name), true);
    }
    exportJSON(p) { return JSON.stringify({ type: 'random-event-director-header', version: 1, preset: normalizeHeader(p) }, null, 2); }
}
