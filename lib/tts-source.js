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
 * Relative ESM imports from the built-in `index.js`.
 * @param {string} source
 * @returns {string[]}
 */
export function providerImportSpecifiers(source) {
    return [...String(source ?? '').matchAll(/from\s+['"](\.\/[^'"]+\.js)['"]/g)].map(match => match[1]);
}
