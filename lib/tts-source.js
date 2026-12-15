/**
 * Read the built-in TTS module source so the extension can follow the copy
 * TauriTavern actually ships (it strips 4-space indented lines and adds providers
 * such as Grok and MiMo) without hard-coding a provider list.
 */

/**
 * @param {string} source
 * @returns {boolean}
 */
export function sourceSkipsIndentedCode(source) {
    return /replace\(\s*\/\^\\s\{4\}\.\*\$\/gm/.test(String(source ?? ''));
}

/**
 * Relative ESM imports from the built-in TTS entry.
 * The entry file itself is not one of them.
 * @param {string} source
 * @returns {string[]}
 */
export function providerImportSpecifiers(source) {
    return [...String(source ?? '').matchAll(/from\s+['"](\.\/[^'"]+\.js)['"]/g)].map(match => match[1]);
}

/**
 * `manifest.js` may be `index.js` or a local rename such as `index-zh2.js`.
 * @param {object} manifest
 * @returns {string}
 */
export function manifestEntryFile(manifest) {
    const field = manifest?.js;
    const value = Array.isArray(field) ? field[0] : field;
    const file = String(value || '').split(/[\\/]/).pop();
    if (!file || !/^[^/]+\.js$/.test(file)) {
        return '';
    }
    return file;
}

/**
 * Absolute URL of the built-in TTS entry on this page.
 * `tauri://localhost/...` stays on that scheme. This is not the third-party
 * module's own URL, and it is not `tt-ext://` (that scheme is only how
 * TauriTavern's service worker fetches third-party files).
 * @param {string} pageHref
 * @param {string} file
 * @returns {string}
 */
export function entryUrlFromPage(pageHref, file) {
    return new URL(`/scripts/extensions/tts/${file}`, pageHref).href;
}

/**
 * A built-in TTS script tag. Third-party extensions live under another directory.
 * @param {string} src Absolute or relative script URL
 * @returns {{href: string, file: string}|null}
 */
export function ttsEntryFromScriptSrc(src) {
    if (!src) {
        return null;
    }
    let url;
    try {
        url = new URL(src, 'http://localhost');
    } catch {
        return null;
    }
    if (url.pathname.includes('/third-party/')) {
        return null;
    }
    const match = url.pathname.match(/\/extensions\/tts\/([^/]+\.js)$/);
    if (!match) {
        return null;
    }
    return { href: url.href, file: match[1] };
}

/**
 * Provider module URLs, resolved the way the live entry resolves its own
 * `from './edge-zh2.js'` imports. The entry module is not included.
 * @param {string} entryHref
 * @param {string} source
 * @returns {string[]}
 */
export function resolveProviderModuleUrls(entryHref, source) {
    let entryPath = '';
    try {
        entryPath = new URL(entryHref).pathname;
    } catch {
        return [];
    }
    const urls = [];
    for (const spec of providerImportSpecifiers(source)) {
        let href = '';
        try {
            href = new URL(spec, entryHref).href;
        } catch {
            continue;
        }
        if (new URL(href).pathname === entryPath) {
            continue;
        }
        urls.push(href);
    }
    return urls;
}

/**
 * @param {object} state
 * @param {number} state.wrapped
 * @param {string} [state.hookReason]
 * @param {boolean} state.worker
 * @param {string} [state.workerReason]
 * @param {string} [state.last]
 * @param {number} [state.hedges]
 * @param {number} [state.retries]
 * @returns {string}
 */
export function formatPrefetchStatus(state) {
    const wrapped = Number(state?.wrapped) || 0;
    const reason = clipReason(state?.hookReason);
    const hooks = wrapped > 0 ? `${wrapped} wrapped` : `0 wrapped (${reason || 'unknown'})`;
    const workerReason = clipReason(state?.workerReason);
    const worker = state?.worker ? 'yes' : (workerReason ? `no (${workerReason})` : 'no');
    const hedges = Number(state?.hedges) || 0;
    const retries = Number(state?.retries) || 0;
    return `hooks: ${hooks}, worker: ${worker}, last: ${state?.last || '—'}, hedge: ${hedges}, retry: ${retries}`;
}

/**
 * @param {string} [value]
 * @returns {string}
 */
function clipReason(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (text.length <= 140) {
        return text;
    }
    return `${text.slice(0, 139)}…`;
}
