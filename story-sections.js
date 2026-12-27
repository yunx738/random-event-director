// All offsets refer to the original entry. Sections are derived in memory and
// never become additional worldbook IDs or independent votes for a category.
const cache = new WeakMap();
const tag = /<%[\s\S]*?(?:%>|$)/g;
const conditionalLine = /^[ \t]*@@(?:if|only_preload|only_generate)\b/im;
const hideMarkup = /<!--[\s\S]*?-->|<(style|script)\b[^>]*>[\s\S]*?<\/\1>|<\/?[a-z][^>]*>|^[ \t]*@@\w+.*$/gim;
const volume = /第[零〇一二三四五六七八九十百千万两\d]+[卷部]/;
const numbered = /第[零〇一二三四五六七八九十百千万两\d]+[卷部章回节篇]/;
const common = /^(?:总说明|总纲|前言|序言|使用说明|全局规则|通用规则)|[·：: ](?:总说明|总纲|全局规则|通用规则)$/;
const clip = (text, length) => text.slice(0, Math.max(0, length)).replace(/[\uD800-\uDBFF]$/, '');

// Treat an unresolved conditional as untrusted. Do not emulate JavaScript,
// evaluate macros or ask the host to run another template pass.
function regions(raw) {
    const result = [];
    let start = 0, depth = 0;
    for (const token of raw.matchAll(tag)) {
        const code = token[0].slice(2,-2).replace(/^[_-]|[_-]$/g,'').trim();
        if (token.index > start) result.push({start, end:token.index, guarded:depth > 0});
        // Only an open block can guard following literal text. A fallback
        // expression such as getvar(...) || 'default' ends inside its tag.
        if (!/^[=#]/.test(code)) {
            const braces = code.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|(['"\x60])(?:\\.|(?!\1)[^\\])*\1/g,'');
            for (const c of braces.match(/[{}]/g) || []) depth = c === '{' ? depth+1 : Math.max(0,depth-1);
        }
        start = token.index + token[0].length;
    }
    if (start < raw.length) result.push({start, end:raw.length, guarded:depth > 0});
    return result;
}

export function visibleStoryText(text) {
    if (conditionalLine.test(text)) return '';
    if (!text.includes('<%')) return text;
    return regions(text).filter(r => !r.guarded).map(r => text.slice(r.start,r.end)).join('\n');
}

function headings(raw) {
    const all = [];
    for (const match of raw.matchAll(/^[ \t]{0,4}(#{1,6}[ \t]+|(?=[【\[]?第|[Cc]hapter\s+\d))([^\r\n]{1,120})\r?$/gm)) {
        const name = match[2].trim();
        if (!match[1] && !/^(?:[【\[]?第[零〇一二三四五六七八九十百千万两\d]+[卷部章回节篇]|chapter\s+\d+)/i.test(name)) continue;
        all.push({start:match.index, name, level:match[1]?.trim().length || 1});
    }
    const base = all.reduce((n, h) => Math.min(n,h.level), 7);
    // Repeated labels such as "篇章定位" describe their parent. Separate real
    // subchapters so an entrance scene cannot bring along its ending.
    const labels = /^(?:篇章定位|静态细纲|卷级约束|使用约束|背景|人物|事件|地点|前置条件|出场人物|注意事项|剧情概要)$/;
    return all.filter(h => h.level === base || numbered.test(h.name) || (h.level === base+1 && !labels.test(h.name)));
}

function splitText(raw, start, end, section, output) {
    while (start < end) {
        let stop = Math.min(end, start + 1400);
        if (stop < end) {
            const window = raw.slice(start + 700, stop);
            const boundary = Math.max(window.lastIndexOf('\n'),window.lastIndexOf('。'),window.lastIndexOf('！'),window.lastIndexOf('？'));
            if (boundary >= 0) stop = start + 701 + boundary;
            if (/[\uD800-\uDBFF]/.test(raw[stop - 1])) stop--;
        }
        const text = raw.slice(start,stop).replace(hideMarkup,' ').trim();
        if (text) output.push({ ...section, start, end:stop, text });
        start = stop;
    }
}

export function sectionsOf(entry) {
    const raw = entry.content || '';
    const existing = cache.get(entry);
    if (existing?.raw === raw) return existing;
    // Replace non-narrative blocks before slicing so that an interior chunk of
    // a long script cannot escape a tag filter. Preserve original offsets.
    const source = raw.replace(/<!--[\s\S]*?-->|<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, s => ' '.repeat(s.length));
    const titles = headings(source.replace(tag, s => s.replace(/[^\r\n]/g,' ')));
    const guarded = !!entry.guarded || conditionalLine.test(source);
    const spans = regions(source);
    const parts = [];
    let parent = '', group = -1, span = 0, root = '';
    const level = titles.reduce((n,h) => Math.min(n,h.level),7);
    if (!titles.length || titles[0].start) titles.unshift({start:0, name:''});
    for (let i = 0; i < titles.length; i++) {
        const {start,name} = titles[i], end = titles[i+1]?.start ?? raw.length;
        const isVolume = volume.test(name) && !/第[零〇一二三四五六七八九十百千万两\d]+[章回节篇]/.test(name);
        if (isVolume) parent = name;
        const kind = isVolume && (/规则|约束|总览|说明/.test(name) || end-start < 200 && titles[i+1]?.level > titles[i].level)
            ? 'volume' : common.test(name) || (!name && titles.length > 1) ? 'intro' : 'body';
        if (titles[i].level === level) root = kind === 'body' ? name : '';
        const ancestor = titles[i].level > level ? root : '';
        group++;
        while (spans[span]?.end <= start) span++;
        for (let j = span; spans[j] && spans[j].start < end; j++) {
            const region = spans[j];
            splitText(source, Math.max(start,region.start), Math.min(end,region.end),
                {heading:name, parent, ancestor, kind, group, guarded:guarded || region.guarded}, parts);
        }
    }
    const result = { raw, parts, titles, guarded:guarded || parts.some(p => p.guarded),
        segmented:raw.length > 12000 || titles.length > 1 || raw.includes('<%') || guarded };
    cache.set(entry, result);
    return result;
}

// Evenly sample across the book, including the ending. Rules and a table
// of contents carry information that the opening chapter alone cannot give.
export function sampleAcross(list, count) {
    if (list.length <= count) return list;
    if (count <= 1) return list.slice(0,Math.max(0,count));
    return Array.from({length:count}, (_,i) => list[Math.round(i*(list.length-1)/(count-1))]);
}

export function entryOverview(entry, budget) {
    const raw = entry.content;
    if (raw.length <= budget) return raw;
    const {titles,parts,guarded} = sectionsOf(entry);
    const label = '[原条目共' + raw.length + '字符，以下仅为定位样本' + (guarded ? '，有条件分支' : '') + ']\n';
    const names = titles.filter(t => t.name).map(t => t.start + ' ' + clip(t.name,60));
    const list = sampleAcross(names, Math.min(180, Math.floor(budget*.32/(names.join('\n').length/(names.length || 1)+1))));
    const outline = list.length ? '目录（原文位置 标题）\n' + clip(list.join('\n'),Math.floor(budget*.34)) + '\n' : '';
    const rules = parts.filter(p => p.kind !== 'body');
    const details = parts.filter(p => p.kind === 'body');
    const sample = (rows, size, maximum) => {
        if (size < 40 || !rows.length) return '';
        const picks = sampleAcross(rows, Math.max(1, Math.min(maximum, Math.floor(size/180))));
        const each = Math.floor(size/picks.length);
        return picks.map(p => clip('[' + p.start + (p.guarded ? ' 条件段' : '') + '] ' + p.text, each-1) + '\n').join('');
    };
    const intro = sample(rules,Math.floor(budget*.3),12);
    const prefix = label + outline + intro;
    const body = sample(details.length ? details : rules,budget-prefix.length,14);
    // Pure program entries may have no text; give the classifier a bounded sample.
    return clip(prefix + (body || (!parts.length ? raw : '')),budget);
}

const compact = text => (text || '').replace(/\s+/g,'');
const clean = value => compact(value).toLowerCase();
export function sceneHeading(entries,recent) {
    const scene = clean(recent.slice(-2600));
    let at = -1, title = '';
    for (const entry of entries) {
        const {parts,segmented} = sectionsOf(entry);
        if (!segmented) continue;
        let group;
        for (const part of parts) {
            if (group === part.group || part.guarded || part.kind !== 'body') continue;
            group = part.group;
            const key = clean(part.heading);
            if (key.length < 3 || !part.parent) continue;
            const pos = scene.lastIndexOf(key);
            if (pos > at) { title = part.parent + ' ' + part.heading; at = pos; }
        }
    }
    return title;
}
export function storyPassages(entries) {
    const passages = [];
    for (const e of entries) {
        if (e.disabled) continue;
        for (const part of sectionsOf(e).parts) {
            // A conditional passage needs proof of activation. Similarity
            // should never unlock it, and there is no need to embed it.
            if (part.guarded) continue;
            const name = clip([e.title,part.parent,part.ancestor,part.heading].filter(Boolean).join(' · '),180);
            passages.push({id:passages.length, text:name + '\n' + part.text, part});
        }
    }
    return passages;
}

export function semanticHits(passages, ranking) {
    const hits = new Map();
    const threshold = Math.max(.42, (ranking[0]?.score || 0) - .09);
    for (const {id,score} of ranking.slice(0,6)) {
        if (score < threshold || !passages[id]) continue;
        hits.set(passages[id].part, score);
    }
    return hits;
}

// Use a literal span, not a title or a variable name, to confirm activation.
function present(part, text) {
    if (!text) return false;
    const line = compact(part.text);
    if (line.length < 4) return false;
    if (part.guarded || line.length <= 72) return text.includes(line);
    return text.includes(line.slice(0,36)) && text.includes(line.slice(-36));
}

export function activeBranches(index, payload) {
    const gated = index.materials.flatMap(e => sectionsOf(e).parts.filter(p => p.guarded));
    if (!gated.length) return;
    const source = payload.messages ?? payload.prompt;
    const actual = typeof source === 'string' ? visibleStoryText(source) : Array.isArray(source)
        ? source.filter(m => m?.role !== 'assistant' && typeof m?.content === 'string')
            .map(m => visibleStoryText(m.content)).join('\n') : '';
    const text = compact(actual);
    return new Set(gated.filter(part => present(part,text)));
}

// Score uncommon phrases in the latest scene even when a book has no headings.
// Repeated boilerplate only counts once per phrase in a passage.
function phrases(text) {
    const keys = new Set();
    for (const word of text.match(/[\p{L}\p{N}]{4,}/gu) || [])
        for (let i = 0; i+4 <= word.length; i++) keys.add(word.slice(i,i+4));
    return keys;
}

export function sceneLookup(recent, preview, semantic = new Map(), activated) {
    const scene = clean(recent.slice(-2600)), prompt = compact(preview);
    const keys = phrases(scene);
    const overlap = part => {
        if (!keys.size) return 0;
        let count = 0;
        for (const word of phrases(clean(part.text))) if (keys.has(word) && ++count === 18) break;
        return count;
    };
    return function locate(e, stageFor) {
        const {parts, segmented, guarded} = sectionsOf(e);
        if (!segmented && !guarded) {
            return {entry:e, hit:parts.some(p => semantic.has(p) || (e.c === 4 && !e.disabled && overlap(p) >= 6))};
        }
        const eligible = parts.filter(p => stageFor(p) !== false);
        const seen = new Set(eligible.filter(p => present(p,prompt)));
        const resolved = [...seen].some(p => p.guarded);
        const allowed = eligible.filter(p => !p.guarded || (resolved ? seen.has(p) : activated?.has(p)));
        if (!allowed.length) return {};
        const matches = [];
        const semanticGroups = new Map();
        const renderedGroups = new Set(allowed.filter(p => p.kind === 'body' && seen.has(p)).map(p => p.group));
        if (!renderedGroups.size && prompt) {
            for (const p of allowed) {
                const name = compact(p.heading);
                if (p.kind === 'body' && name.length >= 3 && prompt.includes(name)) renderedGroups.add(p.group);
            }
        }
        for (const p of allowed) {
            if (p.kind !== 'body') continue;
            const name = clean(p.heading);
            const titleAt = name.length >= 3 || (name.length >= 2 && p.ancestor && scene.includes(clean(p.ancestor)))
                ? scene.lastIndexOf(name) : -1;
            const phase = stageFor(p) === true;
            const shown = renderedGroups.size === 1 && renderedGroups.has(p.group);
            const lexical = overlap(p);
            const vector = semantic.get(p) || 0;
            if (vector) semanticGroups.set(p.group,(semanticGroups.get(p.group) || 0)+1);
            const score = (titleAt >= 0 ? 1 : 0)
                + (p.guarded ? 120 : shown ? 80 : 0) + (phase ? 60 : 0)
                + (lexical >= 4 ? lexical : 0) + vector * 13;
            if (score) matches.push({part:p, score, titleAt});
        }
        // Adjacent chapters can quote one another. Break equally strong
        // matches in favour of a chapter with several supporting passages.
        const support = hit => semanticGroups.get(hit.part.group) || 0;
        const best = matches.sort((a,b) => b.titleAt-a.titleAt || b.score-a.score || support(b)-support(a))[0]?.part;
        const shared = allowed.filter(p => p.kind === 'intro' || (best?.ancestor && p.heading === best.ancestor) ||
            (p.kind === 'volume' && (best?.parent === p.heading || stageFor(p) === true)));
        // Do not take the opening chapter as a default when the player is lost.
        const focus = best || (!guarded && !parts.some(p => p.heading) && (e.c !== 4 || e.content.length <= 12000) ? allowed[0] : null);
        if (!focus && !shared.length) return {};
        const section = focus ? allowed.filter(p => p.group === focus.group && p.kind === 'body') : [];
        const selected = new Set();
        let left = 11500;
        const add = p => {
            if (p && !selected.has(p) && p.text.length + 2 <= left) {
                selected.add(p); left -= p.text.length+2;
            }
        };
        add(focus);
        for (const p of shared) if (left >= 8200) add(p);
        // Carry local context without crossing into another chapter or branch.
        section.sort((a,b) => Math.abs(a.start-focus.start) - Math.abs(b.start-focus.start)).forEach(add);
        const chunks = [...selected].sort((a,b) => a.start-b.start);
        if (!chunks.length) return {};
        const content = chunks.map(p => p.text).join('\n');
        return {entry:{...e, content, section:focus?.heading || undefined, offsets:chunks.map(p => [p.start,p.end])},
            hit:!!best || shared.some(p => stageFor(p) === true)};
    };
}
