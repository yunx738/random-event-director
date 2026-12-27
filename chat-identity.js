function owner(groupId, avatar, id) {
    return (groupId != null ? `group:${groupId}` : `character:${avatar}`) + '/' + id;
}
export function chatIdentity(ctx) {
    const id = ctx?.getCurrentChatId?.() ?? ctx?.chatId;
    if (!id || !ctx?.chatMetadata || !Array.isArray(ctx.chat)) return null;
    return owner(ctx.groupId, ctx.characters?.[ctx.characterId]?.avatar ?? ctx.characterId, id);
}

// A branch or an imported copy can have exactly the same metadata as its parent.
// Only a successful rename of that specific file establishes continuity.
export function renamedChat(ctx, request, result) {
    const from = request.original_file?.replace(/\.jsonl$/i, '');
    const to = result.sanitizedFileName || request.renamed_file?.replace(/\.jsonl$/i, '');
    if (!from || !to || from === to) return;
    const group = request.is_group ? ctx.groups?.find(g => g.chats?.includes(from))?.id : null;
    if (request.is_group ? group == null : !request.avatar_url) return;
    return { from: owner(group, request.avatar_url, from), to: owner(group, request.avatar_url, to) };
}
