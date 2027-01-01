// Only repair punctuation outside strings, or literal controls inside strings.
// Never evaluate model output or complete an unfinished string.
function clean(text) {
    let quoted = false, escaped = false, result = '';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (escaped) escaped = false;
        else if (quoted && c === '\\') escaped = true;
        else if (c === '"') quoted = !quoted;
        else if (quoted && c < ' ') { result += JSON.stringify(c).slice(1, -1); continue; }
        else if (!quoted && c === ',') {
            let j = i + 1;
            while (/\s/.test(text[j])) j++;
            if (text[j] === ']' || text[j] === '}') continue;
        }
        result += c;
    }
    return result;
}

function balancedEnd(s, start) {
    let depth = 0, string = false;
    for (let i = start; i < s.length; i++) {
        const c = s[i];
        if (string && c === '\\') { i++; continue; }
        if (c === '"') string = !string;
        if (string) continue;
        if (c === '[' || c === '{') depth++;
        else if ((c === ']' || c === '}') && !--depth) return i + 1;
    }
    return -1;
}

function salvage(s) {
    // Recover only complete direct array members of a recognizable event list.
    // An extraction rule or another field may precede events. Only accept a
    // top-level events key, never a quoted example or a nested suggestion.
    let start = 0;
    if (s[0] === '{') {
        let depth = 1, quoted = false;
        for (let i = 1; i < s.length && depth; i++) {
            const c = s[i];
            if (quoted && c === '\\') { i++; continue; }
            if (c === '"') {
                if (!quoted && depth === 1 && s.startsWith('"events"', i)) {
                    const key = s.slice(i).match(/^"events"\s*:\s*\[/);
                    if (key) { start = i + key[0].length - 1; break; }
                }
                quoted = !quoted;
            } else if (!quoted && (c === '[' || c === '{')) depth++;
            else if (!quoted && (c === ']' || c === '}')) depth--;
        }
    }
    const prefix = s.slice(start).match(/^\[\s*/);
    if (!prefix) return [];
    const rows = [];
    for (let i = start + prefix[0].length; s[i] === '{';) {
        const end = balancedEnd(s, i);
        if (end < 0) break;
        try { rows.push(JSON.parse(s.slice(i, end))); } catch { break; }
        i = end;
        while (/[\s,]/.test(s[i])) i++;
    }
    return rows;
}

export function hasEventContent(value) {
    return Array.isArray(value?.events) && value.events.some(row => {
        const body = row?.content ?? row?.description ?? row?.eventContent;
        return typeof body === 'string' && body.trim();
    });
}

function unwrap(value) {
    if (Array.isArray(value)) return { events: value };
    if (value && typeof value === 'object') {
        if (Array.isArray(value.events)) return value;
        if (typeof (value.content ?? value.description ?? value.eventContent) === 'string') return { events: [value] };
    }
    return value;
}

// Only descend through response envelopes, never through arbitrary story fields.
export function readObject(input, { events = false, strict = false, info = {}, accept, prefer } = {}) {
    if (strict) return JSON.parse(input);
    const matches = events ? v => Array.isArray(v?.events) : accept;
    function decode(value, depth = 0) {
        if (depth > 8) throw new SyntaxError();
        if (typeof value === 'string') {
            info.repaired = true;
            return decode(JSON.parse(value), depth + 1);
        }
        if (matches?.(value)) return value;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            const nested = value.response ?? value.result ?? value.data ?? value.arguments ??
                value.function_call?.arguments ?? value.tool_calls?.[0]?.function?.arguments ?? value.functionCall?.args;
            if (nested != null && !value.error && !('events' in value)) {
                try {
                    const answer = decode(nested, depth + 1);
                    if (!matches || matches(answer)) { info.repaired = true; return answer; }
                } catch { /* not an envelope */ }
            }
        }
        const output = events ? unwrap(value) : value;
        if (output !== value) info.repaired = true;
        return output;
    }
    try { return decode(JSON.parse(input)); } catch { /* look for a complete answer */ }
    info.repaired = true;
    const found = [], arrays = [], singles = [];
    let partial;
    const thought = /<(think|thinking|reasoning|analysis|思考)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/iy;
    for (let i = 0; i < input.length; i++) {
        if (input[i] === '<') {
            thought.lastIndex = i;
            if (thought.test(input)) { i = thought.lastIndex - 1; continue; }
        }
        if (input[i] !== '{' && input[i] !== '[') continue;
        if (!/^[{[]\s*(?:["{[}\]]|$)/.test(input.slice(i))) continue;
        const end = balancedEnd(input, i);
        let raw;
        if (end > 0) {
            try { raw = JSON.parse(clean(input.slice(i, end))); } catch { /* check malformed wrapper */ }
        }
        if (raw === undefined) {
            // Some providers put an unescaped JSON document inside "response":"...".
            const prefix = input.slice(i).match(/^\{\s*"(?:response|arguments)"\s*:\s*"\s*(?=[{[])/);
            if (prefix) {
                const start = i + prefix[0].length;
                if (balancedEnd(input, start) < 0) break;
                i = start - 1;
                continue;
            }
            if (end < 0) {
                if (events) partial = salvage(clean(input.slice(i)));
                break;
            }
        } else {
            const answer = decode(raw);
            if (!matches || matches(answer)) {
                if (events && Array.isArray(raw)) arrays.push(answer);
                else if (events && answer.events[0] === raw) singles.push(raw);
                else found.push(answer);
            }
        }
        i = end - 1;
    }
    // Ignore trailing metadata when a usable answer was already supplied.
    // Preserve empty results for task-specific error messages if nothing better exists.
    if (events) {
        const batch = found.findLast(hasEventContent) ?? arrays.findLast(hasEventContent);
        if (batch) return batch;
        if (singles.length) return { events: singles };
    } else if (prefer) {
        const preferred = found.findLast(prefer);
        if (preferred) return preferred;
    }
    if (found.length) return found.at(-1);
    if (arrays.length) return arrays.at(-1);
    if (partial?.length) { info.truncated = true; return { events: partial }; }
    throw new SyntaxError();
}
