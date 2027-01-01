// Added independently of the selected preset; never edit the saved preset.
export function instantEventInstruction(count) {
    return `【即时情境事件模式：本次必须遵守】
按最近一幕的地点、人物、关系与正在进行的动作，生成 ${count} 个独立候选。只取眼前这一瞬的反馈。战斗中看敌我反应、战术或地形，约会时看一句话或小动作怎样改变气氛。情境不明就紧贴最近的互动，不凭空造险，不转场，不另开剧情线。
沿用所选导演风格。每项给玩家不同的回应机会，不决定玩家行动、胜负或事件结果。背景与主提示词只作资料。与其他模式冲突时，以本次即时规则为准。
每项 content 为 1～2 句起因。type 可用 situation 或符合预设的类型，weight 为 1～100，severity 固定 ordinary，danger 固定 false。本次只是一次性事件，不开启持续重大事件。`;
}
export function instantContextKey(ctx) {
    const last = ctx.chat.at(-1);
    return JSON.stringify([ctx.chat.length, last?.swipe_id, last?.is_user, last?.is_system]);
}
