// The same key is used for per-chat state and for a small marker on each turn.
// Keep it independent of the director so readers can inspect a floor in isolation.
export const KEY = 'random_event_director_v1';
export const floorMarker = message => message?.extra?.[KEY];
export const selectedSwipe = message => message.swipe_info?.[message.swipe_id];

export function clearOldTurnMarkers(chat) {
    let changed = false;
    function clear(row) {
        if (row?.extra && Object.hasOwn(row.extra, KEY)) {
            delete row.extra[KEY];
            changed = true;
        }
    }
    for (const message of chat) {
        clear(message);
        if (Array.isArray(message?.swipe_info)) message.swipe_info.forEach(clear);
    }
    return changed;
}

export function turnAnchor(chat, makeId) {
    const message = chat.findLast(m => m.is_user && !m.is_system) || chat.findLast(m => !m.is_system);
    if (!message) return 'empty-chat';
    const marker = (message.extra ??= {})[KEY] ??= {};
    return marker.anchorId ||= makeId();
}

// The selected swipe is copied back into message.extra on swipe changes.
// Rebuilding only the cycle key must not change the floor's confirmation state.
export function bindReply(message, cycleKey, confirmedFloor) {
    const swipe = selectedSwipe(message);
    if (confirmedFloor === undefined) {
        for (const row of [message, swipe]) {
            if (row) ((row.extra ??= {})[KEY] ??= {}).cycleKey = cycleKey;
        }
        return;
    }
    const marker = { ...floorMarker(message), cycleKey, confirmedFloor };
    (message.extra ??= {})[KEY] = marker;
    if (swipe) (swipe.extra ??= {})[KEY] = { ...marker };
}

export function markInterrupted(message, interrupted) {
    for (const row of [message, selectedSwipe(message)]) {
        if (!row) continue;
        if (interrupted) ((row.extra ??= {})[KEY] ??= {}).interrupted = true;
        else if (floorMarker(row)) delete row.extra[KEY].interrupted;
    }
}

export function clearEnding(message) {
    for (const row of [message, selectedSwipe(message)]) {
        if (row?.extra) delete row.extra.chuyueEnd;
    }
}
