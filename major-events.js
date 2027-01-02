// The existing majorEvent slot also holds ordinary multi-turn scenes in 3.0.
const brief = (v, n = 160) => typeof v === 'string' ? v.trim().slice(0, n) : '';
export function sceneFields(row) {
    const fields = {};
    for (const key of ['summary', 'core', 'development', 'closing']) {
        const value = key === 'summary' ? brief(row[key]) : typeof row[key] === 'string' ? row[key].trim() : '';
        if (value) fields[key] = value;
    }
    if (row.character && typeof row.character === 'object') {
        const parts = ['name','identity','appearance','personality','motivation','meeting']
            .map(key => brief(row.character[key], 36)).filter(Boolean);
        if (parts.length) fields.castNote = parts.join('，');
    }
    const n = Math.round(Number(row.duration));
    if (row.severity === 'flash') return { ...fields, severity: 'flash', duration: 1 };
    if (Number.isSafeInteger(n) && n > 0) fields.duration = n;
    return { ...fields, severity: row.severity === 'major' ? 'major' : 'ordinary' };
}

export function episodeLength(s, event, fallback) {
    if (event.instant || event.severity === 'flash') return 1;
    const factor = s.storyLength === 'brief' ? .7 : s.storyLength === 'long' ? 1.5 : 1;
    return Math.max(1, Math.round((event.duration || fallback) * factor));
}

export function durationGuide(state) {
    const range = state.lorecodexMode ? '卷间微火花 flash 固定 1、常规插曲 2～5、原典节点 6～14、重大危机 10～20'
        : state.storyMode ? '常规剧情 6～12、重大剧情 12～20、重大危机 15～25'
        : state.progressionMode ? '命轨起始方向用一轮引入，后续每段 3～8，重大危机 8～15'
        : '瞬时 flash 固定 1、普通持续 2～5、重大事件 6～12、重大危机 8～15';
    return '每项填正整数 duration，按有效 AI 回复回合估计自然篇幅。参考：' + range +
        '。只对本池允许的类型估计。按自然篇幅计入来回交谈、尝试、选择与余波，程序会另行应用篇幅倍率。一件小事也可以慢慢写，不用增加支线来填满回合。实际拒绝或解决就可以停。';
}

export function sceneDetail(e) {
    return e?.content || e?.summary || '';
}

// Repeating a possible turn of events on every request makes it look mandatory.
// Give it one opportunity around the middle. A short arc may have no middle.
export function stageDirection(track, continuation) {
    const e = track.event;
    const due = track.turns + 1 >= track.duration;
    const lines = [];
    if (continuation) {
        lines.push('延续「' + e.title + '」，不重复开端。只承接正文已发生的部分。');
        if (!e.core) lines.push('原定起因（仅供核对）：' + e.content);
    }
    if (e.core) lines.push('本段关注：' + e.core);
    if (due && e.closing) lines.push('可停在这里，按实际选择调整：' + e.closing);
    else if (continuation && !due && e.development && track.turns === Math.floor(track.duration / 2))
        lines.push('仅在玩家的回应使它成立且尚未发生时取用：' + e.development);
    lines.push(continuation
        ? '先接住玩家这一步。谈话、尝试或余波可以占满本轮。玩家主动向前时给出实质反馈，遇到需要他决定的地方停下。'
        : '先回应玩家眼前的事，只让一个相关细节进入现场。已有行动就顺势接入，不打断对话或跳到结果。');
    lines.push('不另起事件，不替玩家选择。若已解决、被拒绝或前提失效，顺势放下。不要透露导演提示。');
    return lines.join('\n');
}

export function majorInjection(track) {
    const e = track.event;
    const opening = track.started ? '' : '「' + e.title + '」' + e.content + '\n';
    return opening + stageDirection(track, track.started);
}

export function majorTurnEvent(major) {
    return { id: `${major.id}:ongoing`, title: major.event.title, content: major.event.content,
        type: major.event.type, weight: 10, severity: 'ordinary', majorContinuation: true, status: 'pending' };
}
