// Stable releases use a plain version. The loaded build fixes the data scope until reload.
export const CURRENT_VERSION = '3.6.6';
export const channelFor = version => /-beta(?:\.|$)/.test(version) ? 'beta' : 'main';
export const BUILD_CHANNEL = channelFor(CURRENT_VERSION);
export const labelFor = channel => channel === 'beta' ? 'Beta 测试版' : '正式版';
export const BETA_VERIFIER = '82e5eca48bb88035bd419ae8c9fdadf8f9c198ef997e230c77de4e3ce78ea64b';

export async function verifyInvite(value) {
    if (!value?.trim()) return false;
    if (!globalThis.crypto?.subtle) throw Error('请用 localhost、127.0.0.1 或 HTTPS 打开酒馆后再确认测试密码。');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value.trim()));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === BETA_VERIFIER;
}

// The stable build has no Beta storage service. Transfer only a one-use,
// non-secret confirmation across the refresh, never a password or chat data.
const transitionKey = ctx => 'luna.beta.entry.' + (ctx.currentUser?.handle || 'local');
export async function rememberSwitch(ctx) {
    try {
        sessionStorage.setItem(transitionKey(ctx), JSON.stringify({ verifier:BETA_VERIFIER, until:Date.now()+600000 }));
    } catch { /* Direct activation remains available when tab storage is disabled. */ }
}
export function takeSwitch(ctx) {
    try {
        const key=transitionKey(ctx), raw=sessionStorage.getItem(key);
        if(!raw)return false;
        sessionStorage.removeItem(key);
        const marker=JSON.parse(raw);
        return marker.verifier===BETA_VERIFIER && marker.until>Date.now();
    } catch { return false; }
}
