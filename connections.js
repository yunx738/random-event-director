export const CONNECTION_KEY = 'luna_api_library_v1';
export function connectionConfig(raw = {}) {
    return { mode: 'independent', needsConfirmation: raw.mode === 'current' || raw.needsConfirmation === true, excludeSampling: raw.excludeSampling === true, nonStreaming: raw.nonStreaming === true,
        isolatedEnvironment: raw.isolatedEnvironment === true,
        endpoint: String(raw.endpoint || '').trim().slice(0, 2000),
        apiKey: String(raw.apiKey || '').trim().slice(0, 4000),
        model: String(raw.model || '').trim().slice(0, 200) };
}
export function apiBase(raw) {
    let url;
    try { url = new URL(raw); } catch { throw new Error('请填写完整的副 AI API 地址，例如 https://example.com/v1'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('API 地址须为 HTTP/HTTPS 地址；密钥请填写在密钥框中');
    }
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '');
    return url.toString().replace(/\/+$/, '');
}
export function missingConnectionField(config = {}) {
    try { apiBase(config.endpoint); } catch { return 'endpoint'; }
    if (!config.model?.trim()) return 'model';
    return config.needsConfirmation ? 'save' : null;
}
export function validateConnection(config) {
    apiBase(config.endpoint);
    if (config.needsConfirmation) throw new Error('请在设置中确认独立 API 地址和模型，然后保存副 AI 配置');
    if (!config.model) throw new Error('请填写副 AI 模型 ID，或先拉取并选择模型');
    if (/[\r\n]/.test(config.apiKey)) throw new Error('API 密钥不能包含换行');
}

// Store credentials once per account. A route contains only a slot id.
function library(values) {
    // Expose the old account connection until the first slot save (including deletion).
    if (values?.[CONNECTION_KEY]) return values[CONNECTION_KEY];
    const legacy = values?.random_event_director_connection_v1;
    if (!legacy) return { slots: [], selected: {} };
    const config = connectionConfig(legacy);
    const id = 'legacy-director';
    return { slots: [{ id, name: config.model || '原副 AI', config }], selected: { director: id } };
}
function selectedId(book, system) {
    const id = book.selected[system];
    return id === 'follow' ? book.selected.director : id;
}
export function systemConnection(values, system = 'director') {
    const book = library(values);
    const id = selectedId(book, system);
    const row = book.slots.find(s => s.id === id);
    return { ...connectionConfig(row?.config), slotId: row?.id };
}

export class ConnectionSettings {
    constructor({ storage, persist = () => {}, system = 'director' }) {
        Object.assign(this, { storage, persist, system });
    }
    read() { return systemConnection(this.storage(), this.system); }
    selected() { return library(this.storage()).selected[this.system] || ''; }
    slots() {
        const book = library(this.storage());
        return book.slots.map(({id, name}) => ({
            id, name, users: Object.keys(book.selected).filter(k => selectedId(book,k) === id),
        }));
    }
    get(id) {
        const row = library(this.storage()).slots.find(s => s.id === id);
        if (!row) throw new Error('该档位已删除，请重新选择。');
        return { ...row, config: connectionConfig(row.config) };
    }
    save(raw, { action = 'save', id = this.selected(), name } = {}) {
        const values = this.storage();
        if (!values) throw new Error('连接设置尚未加载。');
        const book = library(values);
        const selected = { ...book.selected };
        let slots = book.slots.slice();
        if (action === 'delete') {
            this.get(id);
            if (Object.keys(selected).some(k => k !== this.system && selectedId(book, k) === id))
                throw new Error('其他系统仍在使用这个档位，请先让它们切换档位。');
            slots = slots.filter(row => row.id !== id);
            if (selected[this.system] === id) delete selected[this.system];
        } else if (action === 'select') {
            this.get(id);
            selected[this.system] = id;
        } else if (action === 'follow' && this.system !== 'director') {
            selected[this.system] = 'follow';
        } else {
            const previous = id && id !== 'follow' ? this.get(id) : null;
            const config = connectionConfig({ ...raw, mode: 'independent', needsConfirmation: false });
            validateConnection(config);
            const label = (name ?? previous?.name ?? (config.model || '默认档位')).trim();
            if (!label) throw new Error('请填写档位名称。');
            if (slots.some(row => row.id !== id && row.name === label)) throw new Error('已有同名档位，请换一个名称。');
            const next = { id: previous?.id || crypto.getRandomValues(new Uint32Array(4)).join('-'), name:label, config };
            if (previous) slots[slots.findIndex(row => row.id === id)] = next;
            else slots.push(next);
            selected[this.system] = next.id;
        }
        values[CONNECTION_KEY] = { slots, selected };
        this.persist();
        return this.read();
    }
}
