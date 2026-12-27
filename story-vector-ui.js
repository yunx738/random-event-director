import { readVectorConfig } from './story-mode.js';
import { validateStoryVectors, testStoryVectors } from './story-vectors.js';

export function mountStoryVectors(host, director, context) {
    host.innerHTML = `
        <label class="red-column">世界书定位（当前聊天）
            <select class="text_pole" data-vector="mode">
                <option value="local">本地定位（默认）</option>
                <option value="vector">向量辅助</option>
            </select>
        </label>
        <p class="red-generation-note">向量辅助会将世界书分段和近期正文发给指定服务，可能额外收费。百万字大纲首次建库可能需要数百次向量请求，之后复用本地缓存。服务不可用时自动使用本地定位。</p>
        <details><summary>向量连接（全局）</summary><div class="red-body">
            <p class="red-generation-note">使用独立的 OpenAI 兼容向量接口，需允许浏览器跨域访问。连接保存在酒馆扩展设置中。每个聊天单独开启，无需重建剧情索引。</p>
            <label class="red-column">API 地址<input class="text_pole" type="url" data-vector="endpoint" placeholder="https://example.com/v1" autocomplete="off" spellcheck="false"></label>
            <label class="red-column">API 密钥（可选）<input class="text_pole" type="password" data-vector="apiKey" placeholder="无需密钥时留空" autocomplete="new-password" spellcheck="false"></label>
            <label class="red-column">向量模型 ID<input class="text_pole" data-vector="model" placeholder="填写服务商提供的向量模型 ID" autocomplete="off" spellcheck="false"></label>
            <div class="red-actions">
                <button class="menu_button" type="button" data-vector="test">测试连接</button>
                <button class="menu_button" type="button" data-vector="save">保存向量连接</button>
            </div>
        </div></details>
        <p class="red-generation-note" data-vector="status" role="status" hidden></p>`;
    const field = key => host.querySelector('[data-vector="' + key + '"]');
    const details = host.querySelector('details'), mode = field('mode'), save = field('save'), test = field('test');
    const keys = ['endpoint', 'apiKey', 'model'];
    const draft = () => Object.fromEntries(keys.map(key => [key, field(key).value.trim()]));
    const status = field('status');
    function notice(text) { status.textContent = text; status.hidden = !text; }
    let saved, owner, request;
    function cancelTest() {
        request?.abort();
        request = null;
        test.textContent = '测试连接';
    }
    function refresh(chat, inDoupo) {
        host.hidden = inDoupo;
        const config = readVectorConfig(context());
        if (owner !== chat?.owner || !saved || keys.some(key => config[key] !== saved[key])) {
            cancelTest();
            notice('');
            for (const key of keys) field(key).value = config[key];
            saved = config;
            owner = chat?.owner;
        }
        const selected = chat?.storyVectorEnabled ? 'vector' : 'local';
        if (mode.value !== selected) mode.value = selected;
        save.disabled = Boolean(director.busy || director.fill || director.discussion?.chatTask);
        mode.disabled = save.disabled || !chat;
    }
    mode.onchange = () => {
        const enabled = mode.value === 'vector';
        cancelTest();
        try {
            const raw = draft();
            if (enabled && keys.some(key => raw[key] !== saved[key])) throw new Error('请先保存向量连接，再选择向量辅助。');
            director.story.setVectorMode(enabled);
            notice(enabled ? '已为本聊天开启向量辅助。首次定位时可能需要分批建立向量索引。' : '已切换为本地定位。');
        } catch (error) {
            mode.value = director.viewState()?.storyVectorEnabled ? 'vector' : 'local';
            if (enabled) details.open = true;
            notice(error.message);
        }
    };
    details.oninput = event => {
        cancelTest();
        notice('');
        // Never carry the previous service's saved key over to a new address.
        if (event.target === field('endpoint') && saved.apiKey && field('apiKey').value === saved.apiKey &&
            field('endpoint').value.trim() !== saved.endpoint) {
            field('apiKey').value = '';
            notice('地址已修改，请按需填写新服务的密钥。');
        }
    };
    save.onclick = () => {
        cancelTest();
        try {
            director.story.saveVectorConfig(draft());
            refresh(director.viewState(), false);
            notice(mode.value === 'vector' ? '向量连接已保存。' : '连接已保存。选择上方的「向量辅助」即可在本聊天启用。');
        } catch (error) { notice(error.message); }
    };
    test.onclick = async () => {
        if (request) { cancelTest(); notice('已取消测试。'); return; }
        const raw = draft();
        try { validateStoryVectors(raw); } catch (error) { notice(error.message); return; }
        const controller = request = new AbortController();
        test.textContent = '取消测试';
        notice('正在用一段测试文本检查向量服务…');
        try {
            const size = await testStoryVectors(raw, controller.signal);
            if (request === controller) notice('连接成功，向量维度为 ' + size + '。');
        } catch {
            if (request === controller) notice('向量测试失败，请检查地址、模型、密钥和服务的跨域设置。');
        } finally {
            if (request === controller) cancelTest();
        }
    };
    return { refresh, dispose: cancelTest };
}
