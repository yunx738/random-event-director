export const styles = {
    natural: {
        name: '自然叙事',
        help: '标题留住一个有意味的瞬间，正文用动作和细节写出变化。',
        title: '像给一幕生活起名。选一个有意味的动作、一句没说完的话或一处和平时不同的细节，读过开场再回看标题，能多懂一层。',
        prompt: '用流畅的中文讲述这一幕，措辞和称呼贴合故事的时代与背景。选一两个能看出人物心思的动作或细节，让情绪从人物反应中显出来。日常的事平实地写，冲突来临时写清眼前的变化。',
    },
    novel: {
        name: '轻小说',
        help: '像动画分集标题，听得出角色的口吻。正文侧重互动、反差与情绪。',
        title: '像这部作品的分集标题。可以借角色的口头禅、偏心的辩解、旁人的吐槽，也可以用一本正经的短题点出反差。温柔或沉重的一幕，用一句朴素的约定或一句藏着心事的话。让熟悉角色的人听得出是谁。',
        prompt: '抓住人物之间的反应差。用原作称呼、语气和小动作，让一个人刚说出口的话被另一个人的反应改变意味。对白有来有回，给玩家留出接话的位置。安静时允许沉默，紧张时保留紧迫感，按原作气质决定幽默的分寸。',
    },
    web: {
        name: '国内网文',
        help: '标题点出局势或反常之处，正文推进一小步，把最想追看的那一步留给你。',
        title: '像连载小说的章名。抓住一句改变局面的话、一个出乎意料的举动或眼前的利害。可用短促的断言，也可前后两拍写出预期与实际的落差。点明哪里值得追看，留住原因或下一步。',
        prompt: '从眼下最有分量的动作或消息起笔，紧跟一个看得见的反应，让局面往前走一步。读者能看出谁想做什么。已有悬念就回应它，事情告一段落时可以写得痛快，不再强加悬念。日常戏可以只是一句话让某人改口，冒险戏可以是机会附带了代价。沿用当前世界的语言和规则，克制夸张。',
    },
    game: {
        name: '游戏事件',
        help: '标题像任务名或地图上的发现，正文直指现场和可以介入的地方。',
        title: '像游戏里的任务名或奇遇名。抓住这次独有的目标、委托人、地点异状或行动，用简洁好记的短语命名。探索时留一点谜面，目标明确时可以用动词起头。',
        prompt: '像游戏里的现场描写一样利落。呈现眼前可用的东西或人物反应，不额外发布任务。用具体线索点出可以介入的地方，信息足够就收笔，不列选项或预告结果。',
    },
};

export const validStyle = value => typeof value === 'string' && Object.hasOwn(styles, value);

export function currentStyle(state) {
    if (validStyle(state?.writingStyle)) return state.writingStyle;
    const suggested = state?.lorecodexMode ? state.lorecodexState?.suggestedWritingStyle
        : state?.storyMode ? state.storyIndex?.writingStyle : null;
    return validStyle(suggested) ? suggested : 'natural';
}

export function writingInstruction(state, kind) {
    const style = styles[currentStyle(state)];
    return [
        '【叙事文风 · ' + style.name + '】',
        '标题 title：' + style.title,
        '从本条开场取题，通常在 14 个字以内，长短相间。同池交替使用不同视角和句式，让各题一眼可辨。避免连续用数量加物件、人物加动作或一串问句。标题不泄露结局，不替玩家表态。',
        '正文 content：' + style.prompt,
        kind === 'instant' ? 'content 只用一两句写当前活动中的局部反馈。' :
            'content 让人看懂眼前一件事，短对话和小动作可以很短。需要交代来由时通常 100～200 字。后续可能与收束条件只放在相应后台字段。',
        '写到玩家能接话或行动的地方就停。不代替玩家回应，不把编剧建议写进现场，避免用抽象比喻总结人物关系。',
    ].join('\n');
}
