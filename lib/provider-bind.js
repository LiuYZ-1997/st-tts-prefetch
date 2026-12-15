/**
 * The built-in TTS provider instance is module-private. Most providers bind
 * `this` while they are constructed or while settings load, which is before
 * any `generateTts` call. Remember that object so a streamed reply can call
 * the real instance. Importing the TTS entry would evaluate a second copy.
 */

/**
 * @param {any} value
 * @returns {boolean}
 */
export function looksLikeTtsProvider(value) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (!proto || proto === Object.prototype) {
        return false;
    }
    return typeof proto.generateTts === 'function' && typeof proto.getVoice === 'function';
}

/**
 * @param {function(object): void} remember
 * @returns {function(): void} Restore the previous `Function.prototype.bind`
 */
export function installProviderBindCapture(remember) {
    const original = Function.prototype.bind;
    if (typeof original !== 'function' || original.__ttsPrefetchBind) {
        return () => {};
    }
    function patchedBind(thisArg, ...args) {
        try {
            if (looksLikeTtsProvider(thisArg)) {
                remember(thisArg);
            }
        } catch {
            // Finding the provider must not break an unrelated bind.
        }
        return original.call(this, thisArg, ...args);
    }
    patchedBind.__ttsPrefetchBind = true;
    Function.prototype.bind = patchedBind;
    return () => {
        if (Function.prototype.bind === patchedBind) {
            Function.prototype.bind = original;
        }
    };
}
