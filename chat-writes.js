import { chatIdentity } from './chat-identity.js';

function canWrite(director, ctx, owner) {
    const current = director.context();
    return !director.disposed && !!owner && !director.chatLoading(current)
        && ctx.chatMetadata === current.chatMetadata && owner === chatIdentity(current);
}

// On Luker, a metadata write can omit anchors and swipe markers added after
// the host saved the reply. Only changes to messages need the full writer.
export function saveChatState(director, ctx, state, { restore = false, messages = false, hostSaving = false, reset = false } = {}) {
    if (!canWrite(director, ctx, state.owner)) return;
    if (!reset) {
        try { director.archive?.save(ctx, state, restore); }
        catch (error) { director.trace('独立事件存档', 'warn', error.message, {}, state.owner, ''); }
    }
    if (!hostSaving) {
        const failed = error => {
            if (reset) return director.log('[随机事件导演] 初始化保存失败', error);
            director.log('[随机事件导演] 状态保存失败', error);
            director.trace('聊天存档', 'warn', '酒馆未能保存当前聊天进度。' + (error?.message || ''), {}, state.owner, '');
        };
        try { Promise.resolve(messages && ctx.saveChat ? ctx.saveChat() : director.persist(ctx)).catch(failed); }
        catch (error) { failed(error); }
    }
    if (!reset) director.changed();
}

export function persistReply(director, ctx, id, message) {
    if (!canWrite(director, ctx, chatIdentity(ctx))) return;
    try { ctx.updateMessageBlock?.(id, message); }
    catch (error) { director.log('刷新事件正文失败', error); }
    const failed = error => director.log('保存事件正文失败', error);
    try { Promise.resolve(ctx.saveChatDebounced ? ctx.saveChatDebounced() : ctx.saveChat?.()).catch(failed); }
    catch (error) { failed(error); }
}
