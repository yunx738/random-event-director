import { stageDirection } from './major-events.js';

// Runtime direction only: the selected director preset remains unchanged.
export function progressionFocus(state) {
    return state.progression?.started ? `${state.progression.id}:stages:${state.progression.revision}` : '';
}
export function progressionPoolInstruction(direction) {
    const next = direction.stageIndex + 1;
    return [
        '【事件推进模式】',
        '起始事件：' + direction.root.title + '\n' + direction.root.content,
        direction.stageIndex > 0 && '上一段引导：' + direction.event.title + '\n' + (direction.event.core || direction.event.content),
        '即将抽取第 ' + next + ' / ' + direction.cycles + ' 个后续事件。上述引导只用来辨认同一条线，以本局正文核实实际发展。',
        '一个后续阶段可以只是对上一步的回应。玩家提问就让人作答，行动就让结果可见，作出选择就保留其影响。不重演起因，不给已解决的事追加障碍。若玩家拒绝或离开，写拒绝后的反应或善后，不换人再邀。',
        '候选可以围绕同一件事，区别在人物的态度、可行办法或具体反馈。按各自内容估计篇幅，保留所选导演风格与输出格式，不替玩家行动。',
        next === direction.cycles && '这是最后一个后续阶段，优先写成果、交代或告别，允许留白，不为下一个任务埋钩子。',
    ].filter(Boolean).join('\n');
}
export function progressionInjection(direction, continuation = true) {
    if (!direction) return '';
    if (direction.stageIndex === 0 && !direction.event?.danger)
        return '本轮只引入起始事件，给玩家第一次回应的机会。未确认的后果留到后续，不代替玩家作决定。';
    return '[Ongoing event direction]\n' + (direction.stageIndex ? '承接「' + direction.root.title + '」的实际发展。\n' : '')
        + stageDirection(direction, continuation);
}
export function progressionTurnEvent(direction) {
    return { ...direction.event, id: `${direction.id}:ongoing`, severity: 'ordinary',
        progressionContinuation: true, status: 'pending' };
}
