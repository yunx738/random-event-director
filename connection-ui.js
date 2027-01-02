import { missingConnectionField, connectionConfig } from './connections.js';
import { requestModels } from './api.js';

export function mountConnectionUI(host, director, doc) {
    host.innerHTML = `<details class="red-connection" open><summary>副 AI 连接</summary><div class="red-body">
      <strong data-slot-current></strong>
      <label class="red-column">API 档位<select class="text_pole" data-slot-picker></select></label>
      <div class="red-actions">
        <button type="button" class="menu_button" data-slot-use>使用此档</button>
        <button type="button" class="menu_button" data-slot-new>＋ 新建档位</button>
        <button type="button" class="menu_button" data-slot-delete>删除档位</button>
      </div>
      <p class="red-help" data-slot-usage></p>
      <div data-slot-editor class="red-body">
      <label class="red-column">档位名称<input class="text_pole" data-slot-name autocomplete="off" placeholder="例如 日常、精写、备用"></label>
      <p class="red-connection-guide" data-connection-role="guide" aria-live="polite"></p>
      <div data-connection-role="own" class="red-body">
        <label class="red-column">API 地址（必填）<input required class="text_pole" type="url" data-connection="endpoint" placeholder="https://example.com/v1" autocomplete="off"></label>
        <label class="red-column">API 密钥（按服务商要求）<input class="text_pole" type="password" data-connection="apiKey" placeholder="填写该地址对应的密钥；无需密钥时可留空" autocomplete="new-password" spellcheck="false"></label>
        <label class="red-column">模型 ID（必填）<input required class="text_pole" data-connection="model" placeholder="填写 API 提供方的模型 ID" autocomplete="off"></label>
        <div class="red-actions"><button type="button" class="menu_button" data-connection-action="models">拉取模型</button></div>
        <label class="red-column">选择模型<select class="text_pole" data-connection-role="models"><option value="">先拉取模型，或在上方手动填写</option></select></label>
        <p class="red-help">拉取使用上方填写的地址和密钥。选择模型后点击保存；无需先填写模型 ID。</p>
        <p class="red-help">支持 OpenAI 兼容接口。配置保存到酒馆扩展设置，密钥不随导演或头部预设导出。</p>
      </div><label class="checkbox_label"><input type="checkbox" data-connection="nonStreaming">使用非流式请求</label>
      <p class="red-help">默认流式接收并显示进度。接口不支持流式时可开启。</p>
      <label class="checkbox_label"><input type="checkbox" data-connection="isolatedEnvironment">启用初月独立环境（测试）</label>
      <p class="red-generation-note">初月因不明原因更新事件池失败时，可以试试这个选项。</p>
      <label class="checkbox_label"><input type="checkbox" data-connection="excludeSampling">排除温度与采样参数（兼容模式）</label>
      <p class="red-help">勾选后，副 AI 的事件生成和小窗讨论不发送 presence_penalty、frequency_penalty、top_p、top_k、temperature 及 reasoning_effort（推理强度），使用接口默认值。</p>
      </div>
      <button type="button" class="menu_button" data-connection-action="save">保存并使用</button>
      <p data-connection-role="notice" aria-live="polite"></p></div></details>`;
    const root = host.querySelector('.red-connection'), fields = new Map(Array.from(root.querySelectorAll('[data-connection]'), el => [el.dataset.connection, el]));
    const field = key => fields.get(key);
    const modelList = root.querySelector('[data-connection-role="models"]'), modelButton = root.querySelector('[data-connection-action="models"]');
    const notice = root.querySelector('[data-connection-role="notice"]');
    let fingerprint = '', disposed = false, modelRequest = null, modelSource = '';
    const source = () => JSON.stringify([field('endpoint').value, field('apiKey').value, field('isolatedEnvironment').checked]);
    function invalidateModels() {
        modelRequest?.abort(); modelRequest = null; modelSource = '';
        modelList.replaceChildren(new Option('先拉取模型，或在上方手动填写', ''));
        modelButton.textContent = '拉取模型';
    }
    const draft = () => connectionConfig({
        endpoint: field('endpoint').value, model: field('model').value, apiKey: field('apiKey').value,
        excludeSampling: field('excludeSampling').checked, nonStreaming: field('nonStreaming').checked,
        isolatedEnvironment: field('isolatedEnvironment').checked,
    });
    const guide = root.querySelector('[data-connection-role="guide"]');
    const library = director.connection;
    const pickerSlot = root.querySelector('[data-slot-picker]');
    const label = root.querySelector('[data-slot-name]');
    const current = root.querySelector('[data-slot-current]');
    const usage = root.querySelector('[data-slot-usage]');
    const use = root.querySelector('[data-slot-use]');
    const create = root.querySelector('[data-slot-new]');
    const remove = root.querySelector('[data-slot-delete]');
    const apply = root.querySelector('[data-connection-action="save"]');
    const editor = root.querySelector('[data-slot-editor]');
    let selected, editing, menuKey, initialName, saving = false;
    const busy = () => director.busy || saving || !library;
    function show(id) {
        invalidateModels();
        notice.textContent = '';
        editing = id;
        pickerSlot.value = id;
        const row = id && id !== 'follow' ? library.get(id) : null;
        const config = row?.config || connectionConfig();
        fingerprint = JSON.stringify(config);
        initialName = row?.name;
        label.value = row?.name || (!library?.slots().length ? '默认档位' : '');
        for (const key of ['endpoint','apiKey','model']) field(key).value = config[key];
        for (const key of ['excludeSampling','nonStreaming','isolatedEnvironment']) field(key).checked = config[key];
        editor.hidden = id === 'follow';
    }
    function guideUser() {
        const row = editing && editing !== 'follow' ? library.get(editing) : null;
        const changed = !row || label.value.trim() !== row.name || JSON.stringify(draft()) !== fingerprint;
        root.dataset.pending = String(editing !== selected || (editing !== 'follow' && changed));
        const missing = missingConnectionField(draft());
        guide.hidden = !missing;
        guide.textContent = missing === 'endpoint' ? '填写完整 API 地址，再输入密钥或选择无需密钥的服务。'
            : '请拉取模型或手动输入模型 ID。';
        use.hidden = !editing || editing === selected || (editing !== 'follow' && changed);
        apply.hidden = !use.hidden || editing === 'follow';
        use.textContent = editing === 'follow' ? '跟随初月导演' : '使用此档';
        apply.textContent = changed ? '保存并使用' : '保存档位';
    }
    function refresh() {
        if (disposed) return;
        const slots = library?.slots() || [];
        const active = library?.selected() || '';
        const menu = JSON.stringify(slots);
        const reset = selected !== active || (editing && editing !== 'follow' &&
            (slots.find(s => s.id === editing)?.name !== initialName || JSON.stringify(library.get(editing).config) !== fingerprint));
        if (menu !== menuKey) {
            menuKey = menu;
            pickerSlot.replaceChildren(new Option('＋ 新建档位', ''), ...slots.map(row => new Option(row.name, row.id)));

        }
        selected = active;
        if (reset) show(active);
        pickerSlot.value = editing;
        const row = slots.find(s => s.id === editing);
        const activeName = slots.find(s => s.id === active)?.name;
        current.textContent = '当前使用 · ' + (activeName || (active === 'follow' ? '跟随初月导演' : '尚未选择'));
        usage.textContent = '选择已有档位后点「使用此档」。切换编辑对象会放弃未保存的内容。';
        for (const control of root.querySelectorAll('input,select,button')) control.disabled = busy();
        remove.disabled ||= !row;
        guideUser();
        modelButton.disabled ||= !!modelRequest || missingConnectionField(draft()) === 'endpoint';
        modelList.disabled ||= modelList.options.length <= 1;
    }
    async function save(deleting = false) {
        if (busy()) return;
        const id = editing;
        try {
            const row = id && id !== 'follow' ? library.get(id) : null;
            const action = deleting ? 'delete' : id === 'follow' ? 'follow' :
                row && label.value.trim() === row.name && JSON.stringify(draft()) === fingerprint ? 'select' : 'save';
            if (deleting && (!row || !doc.defaultView.confirm('删除档位「' + row.name + '」及其连接配置？'))) return;

            saving = true;
            director.applyConnection(draft(), { action, id, name: label.value }, library);
            selected = undefined;
            refresh();

            if (disposed) return;
            notice.textContent = deleting ? '档位已删除。' : '已保存当前选择。';
            if (!deleting) root.dispatchEvent(new Event('red-connection-saved', {bubbles:true}));
        } catch (e) {
            if (!disposed) notice.textContent = e.message;
        } finally {
            saving = false;
            refresh();
        }
    }
    async function loadModels() {
        if (modelRequest || busy()) return;
        invalidateModels();
        const controller = new AbortController(), captured = source();
        modelRequest = controller; modelButton.textContent = '正在拉取…'; notice.textContent = '正在拉取模型列表…'; refresh();
        try {
            const models = await requestModels(director.context(), draft(), controller.signal);
            if (disposed || controller.signal.aborted || source() !== captured) return;
            modelSource = captured;
            modelList.replaceChildren(new Option('请选择模型', ''), ...models.map(id => new Option(id, id)));
            modelList.value = models.includes(field('model').value) ? field('model').value : '';
            notice.textContent = `已拉取 ${models.length} 个模型。选择后请保存档位。`;
        } catch (e) {
            if (!disposed && !controller.signal.aborted && source() === captured) notice.textContent = e.message;
        } finally {
            if (modelRequest === controller) { modelRequest = null; modelButton.textContent = '拉取模型'; refresh(); }
        }
    }
    const input = event => {
        if (event.target === pickerSlot) return;
        guideUser();
        if (['endpoint', 'apiKey', 'isolatedEnvironment'].includes(event.target.dataset.connection)) {
            invalidateModels(); notice.textContent = ''; refresh();
        } else if (event.target.dataset.connection === 'model') {
            modelList.value = field('model').value; guideUser();
        }
    };
    const change = event => {
        if (event.target === pickerSlot) { show(pickerSlot.value); refresh(); return; }
        if (event.target === modelList && modelSource === source() && modelList.value) field('model').value = modelList.value;
        guideUser();
    };
    const click = event => {
        if (event.target === use) { void save(); return; }
        if (event.target === create) { show(''); refresh(); label.focus(); label.select(); return; }
        if (event.target === remove) { void save(true); return; }
        if (event.target.closest('[data-connection-action="save"]')) void save();
        else if (event.target.closest('[data-connection-action="models"]')) void loadModels();
    };
    root.addEventListener('input', input); root.addEventListener('change', change); root.addEventListener('click', click); refresh();
    return { refresh, dispose() { disposed = true; invalidateModels(); root.removeEventListener('input', input); root.removeEventListener('change', change); root.removeEventListener('click', click); root.remove(); } };
}
