/**
 * The TTS job queue is module-private. SillyTavern and TauriTavern both expose
 * `globalThis.debugTtsPlayback`, which passes the live queue objects to
 * `JSON.stringify`. Capturing those arguments yields the real arrays, so later
 * paragraphs can be prefetched and injected without replacing the player.
 */

/**
 * @param {any} value
 * @returns {boolean}
 */
export function isTtsDebugSnapshot(value) {
    return Boolean(
        value
        && typeof value === 'object'
        && Array.isArray(value.ttsJobQueue)
        && Array.isArray(value.audioJobQueue)
        && Object.prototype.hasOwnProperty.call(value, 'currentTtsJob')
        && Object.prototype.hasOwnProperty.call(value, 'voiceMap')
        && value.ttsConfig,
    );
}

/**
 * @param {object} env
 * @param {function(): void} env.debugFn
 * @param {function} env.stringify
 * @param {function} env.setStringify
 * @param {function} env.log
 * @param {function} env.setLog
 * @returns {object|null}
 */
export function captureTtsState(env) {
    let captured = null;
    env.setStringify((value, replacer, space) => {
        if (isTtsDebugSnapshot(value)) {
            captured = value;
        }
        return env.stringify(value, replacer, space);
    });
    env.setLog(() => {});
    try {
        env.debugFn();
    } catch {
        // JSON.stringify throws on a circular settings object after the live
        // queues have already been captured. Keep that capture.
    } finally {
        env.setStringify(env.stringify);
        env.setLog(env.log);
    }
    return captured;
}

/**
 * Browser binding for `captureTtsState`.
 * @returns {object|null}
 */
export function captureBrowserTtsState() {
    const debugFn = globalThis.debugTtsPlayback;
    if (typeof debugFn !== 'function') {
        return null;
    }
    return captureTtsState({
        debugFn,
        stringify: JSON.stringify,
        setStringify(fn) {
            JSON.stringify = fn;
        },
        log: console.log,
        setLog(fn) {
            console.log = fn;
        },
    });
}
