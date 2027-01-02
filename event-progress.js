import { cleanedNarrative, hasNarrativeContent } from './story-text.js';
import { completedStory } from './story-worldbook.js';
import { selectedSwipe } from './floor-markers.js';

export function activeTrack(s) {
    return s?.storyEpisode || s?.lorecodexEpisode || s?.majorEvent || (s?.progression?.awaitingNext ? null : s?.progression);
}

export function prepareTrack(s, ctx, track, turns = 0) {
    track.endToken = makeToken();
    track.turns = turns;
    track.baseTurns = turns;
    track.startFloor = ctx.chat.length;
    track.nextFloor = ctx.chat.length;
    track.floors = [];
    delete track.stoppedFloor;
    track.ending = s.endingMode;
}

function makeToken() {
    const number = crypto.getRandomValues(new Uint32Array(1))[0];
    return '※CY' + number.toString(36).toUpperCase().padStart(7, '0').slice(-5) + '※';
}

const PRE_BLOCK_OR_TEXT_RE = /<(pre|story_driver|acg_think|combat_driver|lore_search|parallel_line_drive|ending_draft)\b[^>]*>[\s\S]*?<\/\1\s*>|[^<]+|</gi;
const PRE_BLOCK_RE = /<(pre|story_driver|acg_think|combat_driver|lore_search|parallel_line_drive|ending_draft)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

export function hasTokenOutsidePre(text, token) {
    if (typeof text !== 'string' || !token) return false;
    return text.replace(PRE_BLOCK_RE, '').includes(token);
}

export function stripTokenOutsidePre(text, token) {
    if (typeof text !== 'string' || !token) return text;
    return text.replace(PRE_BLOCK_OR_TEXT_RE, (part, tag) => tag ? part : part.replaceAll(token, ''));
}

export function peekAndStripDraftEndToken(message, track) {
    const token = track?.endToken;
    if (!message || !token || typeof message.mes !== 'string') return false;
    const found = hasTokenOutsidePre(message.mes, token);
    if (found) {
        message.mes = stripTokenOutsidePre(message.mes, token);
        if (typeof message.swipes?.[message.swipe_id] === 'string')
            message.swipes[message.swipe_id] = stripTokenOutsidePre(message.swipes[message.swipe_id], token);
    }
    return found;
}

export function stampEnding(track, message) {
    const token = track?.endToken;
    if (!message || !token) return false;
    const swipe = selectedSwipe(message);
    const stamp = replyStamp(message);
    for (const row of [message, swipe]) {
        if (!row) continue;
        (row.extra ??= {}).chuyueEnd = { token, stamp };
    }
    return true;
}

// Keep the result on the selected reply, never infer it from another swipe.
export function readEnding(track, message) {
    const token = track?.endToken;
    const text = typeof message?.mes === 'string' ? message.mes : '';
    if (!token) return completedStory(text);
    const swipe = selectedSwipe(message);
    const found = hasTokenOutsidePre(text, token);
    const saved = swipe ? swipe.extra?.chuyueEnd : message.extra?.chuyueEnd;
    if (!found && saved?.token === token && saved.stamp === replyStamp(message)) return true;
    if (found) {
        message.mes = stripTokenOutsidePre(text, token);
        if (typeof message.swipes?.[message.swipe_id] === 'string')
            message.swipes[message.swipe_id] = stripTokenOutsidePre(message.swipes[message.swipe_id], token);
    }
    for (const row of [message, swipe]) {
        if (!row) continue;
        if (found) (row.extra ??= {}).chuyueEnd = { token, stamp: replyStamp(message) };
        else if (row.extra?.chuyueEnd) delete row.extra.chuyueEnd;
    }
    return found;
}

export function replyStamp(message) {
    // BBS may append ledger notes after the director has consumed the token.
    const body = String(message?.mes || '')
        .replace(/\r?\n<(bbs_items|bbs_vars)>[\s\S]*?<\/\1>/gi, '')
        .replace(/\n*<!--so-theater:[\s\S]*?<!--\/so-theater-->/gi, '');
    return [message.swipe_id ?? 0, message.gen_started ?? '', body.length, body.slice(-32)].join('|');
}

// Both hosts splice swipe_info before emitting MESSAGE_SWIPE_DELETED, but
// message.extra may still describe the deleted reply until MESSAGE_SWIPED.
export function reindexEndings(message, deleted, selected) {
    function shift(row, index) {
        const saved = row?.extra?.chuyueEnd;
        if (index >= deleted && saved?.stamp?.startsWith((index + 1) + '|'))
            saved.stamp = index + saved.stamp.slice(saved.stamp.indexOf('|'));
    }
    if (message.extra?.chuyueEnd?.stamp?.startsWith(deleted + '|')) delete message.extra.chuyueEnd;
    else shift(message, selected);
    message.swipe_info?.forEach(shift);
}

export function endingPrompt(track, remind = false) {
    if (!track || (track.stageIndex === 0 && !track.event?.danger)) return '';
    const due = track.turns + 1 >= track.duration;
    const token = track.endToken ??= makeToken();
    const end = `保持回复格式和开头结构。仅当本段核心在本轮确已解决、被明确拒绝或失效时，在正文开头或第一句话中尽早插入一次 ${token}，无需单独成行，不要留到末尾。仅仅登场、对话暂停、得到一条线索或正等玩家决定时仍可继续，不写标识。`;
    if (remind && !due) return '【当前事件收尾提醒】请优先考虑在本轮自然收尾，允许保留余波。若仍有必要，可以继续展开。\n' + end;
    if (!due) return end;
    return (track.ending === 'smart'
        ? '【当前事件收尾提醒】已达到预计长度。有落点就让这一幕停下，关键选择未作或玩家仍在深入时可以继续。'
        : '【当前事件进入收尾阶段】本轮停在一个自然落点，未决问题留给玩家，允许保留余波，不另开新事件。') + '\n' + end;
}

export function validFloor(m, ended = false) {
    return m && !m.is_user && !m.is_system && m.extra?.bbs_internal_notice !== 'backlog'
        && (m.gen_finished || ended) && hasNarrativeContent(m);
}

export const MIN_PROGRESS_LENGTH = 500;

export function progressLength(message) {
    if (!message || message.is_user || message.is_system) return 0;
    if (/^\s*<(?:!doctype html|html)\b/i.test(message.mes) &&
        (/<title>[^<]*(?:\b[45]\d\d\b|bad gateway|gateway timeout|service unavailable)/i.test(message.mes)
            || /cloudflare ray id/i.test(message.mes))) return 0;
    const text = cleanedNarrative(message).replace(/※CY[A-Z0-9]{5}※|<!--[\s\S]*?-->|<\/?[\p{L}_][^<>]*>/gu, '');
    return Array.from(text.replace(/\s/gu, '')).length;
}

export function recordFloor(track, id, message, key, ended = false, options = null) {
    if (!Number.isInteger(id) || !validFloor(message, ended) || progressLength(message) < MIN_PROGRESS_LENGTH || id < track.nextFloor ||
        track.floors.some(row => row.id === id || row.key === key)) return null;
    track.floors.push({ id, key });
    track.nextFloor = id + 1;
    track.turns = track.baseTurns + track.floors.length;
    let marker = readEnding(track, message);
    if (!marker && options?.forceMarker && track.endToken) marker = stampEnding(track, message);
    const finished = (track.stageIndex === 0 && !track.event?.danger) || marker === true || (track.ending !== 'smart' && track.turns >= track.duration);
    return { marker, finished };
}
