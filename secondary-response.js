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

// A stream can yield its first frame well after sendRequest resolves. Read
// the matching complete document only after the native iterator is exhausted.
export async function readSecondaryResponse(result, response, signal, onProgress, kind) {
    let reasoning = false;
    const resultText = (text, truncated) => {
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
