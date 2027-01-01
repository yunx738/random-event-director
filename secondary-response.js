import { hasEventContent, readObject } from './json-reader.js';
import { hasToolCall } from './request-isolation.js';
import { GenerationError } from './generation-errors.js';
import { stripReasoning } from './story-text.js';

function checkRefinementResult(value) {
    const choice = value?.choices?.[0];
    const candidate = value?.candidates?.[0];
    const finish = String(choice?.finish_reason ?? candidate?.finishReason ?? value?.finish_reason ?? value?.finishReason ?? '').toLowerCase();
    const block = value?.promptFeedback?.blockReason;
    if ((block && block !== 'BLOCK_REASON_UNSPECIFIED') || ['content_filter', 'safety', 'blocklist', 'prohibited_content', 'recitation'].includes(finish)) {
        throw new GenerationError('content-filter', '副 AI 服务未提供可用的精炼正文');
    }
    if (choice?.message?.refusal || choice?.delta?.refusal || value?.refusal ||
        choice?.message?.content?.some?.(part => part?.type === 'refusal')) {
        throw new GenerationError('refusal', '副 AI 拒绝了本次精炼');
    }
    return ['length', 'max_tokens'].includes(finish);
}

function hasReasoning(value) {
    const choice = value?.choices?.[0];
    const message = choice?.delta ?? choice?.message ?? value;
    return Boolean(message?.reasoning_content || message?.reasoning || value?.state?.reasoning);
}

// Collect arguments as data only. Never execute a tool or treat a diagnostic as prose.
function outputCollector(kind) {
    const calls = new Map();
    let blocked = false;
    function add(frame) {
        const choice = frame?.choices?.[0], candidate = frame?.candidates?.[0] ?? frame;
        const message = choice?.delta ?? choice?.message ?? frame;
        const reason = choice?.finish_reason ?? candidate?.finishReason ?? frame?.finish_reason;
        if (message?.refusal || frame?.refusal || frame?.promptFeedback?.blockReason ||
            /filter|safety|blocklist|prohibited|recitation/i.test(reason)) blocked = true;
        function save(id, args) {
            if (args == null) return;
            const text = typeof args === 'string' ? args : JSON.stringify(args);
            calls.set(id, (choice?.delta ? calls.get(id) ?? '' : '') + text);
        }
        if (Array.isArray(message?.tool_calls)) message.tool_calls.forEach((t,i) => save(t?.index ?? i, t?.function?.arguments));
        save('legacy', message?.function_call?.arguments);
        if (Array.isArray(candidate?.content?.parts)) candidate.content.parts.forEach((p,i) => save('part'+i, p?.functionCall?.args));
        if (/^MALFORMED_FUNCTION_CALL$/i.test(reason)) save('finish', candidate?.finishMessage ?? choice?.finish_message ?? frame?.finish_message);
    }
    function recover(content) {
        if (blocked || !calls.size) return;
        const keys = {
            chat:['reply'],
            index:['entries'], finalIndex:['entries','storyMode'], indexTypes:['storyMode'], adapt:['exclude'], unlock:['allowed'],
        }[kind] ?? (['pool','story','guide','instant','doupo'].includes(kind) ? ['events'] : []);
        if (!keys.length) return;
        const events = keys.includes('events');
        const accept = events ? hasEventContent : v => keys.some(k => {
            if (k === 'reply') return typeof v?.reply === 'string' && v.reply.trim();
            if (k === 'storyMode' || k === 'kind') return typeof v?.[k] === 'string' && v[k].trim();
            return k === 'memory' ? v?.memory != null : Array.isArray(v?.[k]);
        });
        if (typeof content === 'string' && content.trim()) {
            try {
                const info = {};
                const answer = readObject(content, { events, accept, info });
                if (!info.truncated && accept(answer)) return content;
            } catch { /* prose accompanying a structured tool response */ }
        }
        for (const text of calls.values()) {
            try {
                const value = readObject(text, { accept });
                if (accept(value)) return JSON.stringify(value);
            } catch { /* incomplete or unrelated tool */ }
        }
    }
    return { add, recover };
}

// A stream can yield its first frame well after sendRequest resolves. Read
// the matching complete document only after the native iterator is exhausted.
export async function readSecondaryResponse(result, response, signal, onProgress, kind) {
    let reasoning = false;
    const outputs = outputCollector(kind);
    const resultText = (text, truncated) => {
        text = outputs.recover(text) ?? text;
        if ((response.toolCall || reasoning) && !stripReasoning(text)) {
            if (response.toolCall) throw new GenerationError('tool-calls', '副 AI 返回了工具调用（tool_calls），未提供可用正文');
            throw new GenerationError('reasoning-only', '副 AI 只返回了推理内容，未提供可用正文');
        }
        return truncated ? { content: text, truncated } : text;
    };
    // Both hosts expose a stream factory yielding cumulative text, not deltas.
    if (typeof result === 'function') result = result();
    const streaming = typeof result?.[Symbol.asyncIterator] === 'function';
    if (streaming) {
        let text = '', truncated = false;
        try {
            for await (const frame of result) {
                signal.throwIfAborted();
                if (frame?.error) throw Object.assign(new Error(frame.error.message || '流式接口返回错误'), { status: frame.status ?? frame.error.code });
                outputs.add(frame);
                response.toolCall ||= hasToolCall(frame);
                reasoning ||= hasReasoning(frame);
                if (kind === 'refinement') truncated = checkRefinementResult(frame) || truncated;
                if (typeof frame?.text === 'string') text = frame.text;
                else if (typeof frame?.choices?.[0]?.delta?.content === 'string') text += frame.choices[0].delta.content;
                onProgress(text.length);
            }
        } catch (error) {
            // Luker rejects a non-SSE body, while SillyTavern can yield no frames.
            if (text.trim() || (!response.document && !response.oversized) ||
                error?.name !== 'ProtocolParseError' || error.stage !== 'sse') throw error;
        }
        signal.throwIfAborted();
        if (text.trim()) return resultText(text, truncated);
        if (response.oversized) throw new GenerationError('oversized-response', '副 AI 的完整 JSON 响应过大，无法恢复正文');
        if (!response.document) return resultText(text, truncated);
        result = response.document;
    }
    if (result?.error) {
        const error = new Error(result.error.message || String(result.error));
        error.status = result.status ?? result.error.status ?? result.error.code;
        throw error;
    }
    outputs.add(result);
    if (Array.isArray(result?.outputFrames)) result.outputFrames.forEach(outputs.add);
    response.toolCall ||= hasToolCall(result);
    reasoning ||= hasReasoning(result);
    const truncated = kind === 'refinement' && checkRefinementResult(result);
    // Hosts may return an extracted message, an OpenAI response, or plain text.
    const content = typeof result === 'string' ? result
        : result?.content ?? result?.choices?.[0]?.message?.content ?? result?.choices?.[0]?.text;
    const text = !Array.isArray(content) ? content : content.map(part => typeof part === 'string' ? part
        : ['text', 'output_text'].includes(part?.type) ? part.text : '').join('');
    const output = resultText(text, truncated);
    if (streaming && typeof text === 'string' && text.trim()) onProgress(text.length, 'recovered-json');
    return output;
}
