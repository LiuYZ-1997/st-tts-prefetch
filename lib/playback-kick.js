/**
 * The built-in TTS worker polls about once a second. After a short paragraph
 * ends it often starts the next `generateTts` in that same turn, pushes the
 * audio only after an `await`, and does not look at the audio queue again
 * until the next poll. A paragraph that was already synthesized then waits
 * in silence.
 *
 * The caller kicks only when the worker is idle, the user did not pause, and
 * the audio element itself is not playing. The kick is the built-in `ended`
 * handler, which is what already calls the worker.
 */

/**
 * @param {object} state
 * @param {object} [state.audio]
 * @param {number} [state.queueLength]
 * @param {boolean} [state.processorReady]
 * @param {boolean} [state.userPaused]
 * @returns {boolean}
 */
export function shouldKickPlayback(state) {
    const audio = state?.audio;
    if (!audio) {
        return false;
    }
    if (!state.queueLength) {
        return false;
    }
    if (state.userPaused) {
        return false;
    }
    if (!state.processorReady) {
        return false;
    }
    if (!audio.paused && !audio.ended) {
        return false;
    }
    return true;
}

/**
 * Which built-in entry point should run when audio is already queued.
 * The ended handler exists only after the first clip has been handed to the
 * player. Before that, the worker timer itself is what looks at the queue.
 * @param {object} state
 * @param {boolean} [state.hasEndedHandler]
 * @param {boolean} [state.hasWorker]
 * @returns {'ended' | 'worker' | 'none'}
 */
export function playbackKickAction(state) {
    if (!shouldKickPlayback(state)) {
        return 'none';
    }
    if (state.hasEndedHandler) {
        return 'ended';
    }
    if (state.hasWorker) {
        return 'worker';
    }
    return 'none';
}

/**
 * The TTS worker is `setInterval(wrapper.update.bind(wrapper), 1000)` at the
 * end of TTS init. A later 1000ms timer in that file is the streaming poll.
 * JavaScriptCore often omits the TTS file from the stack, so a bound `update`
 * callback, or a native callback registered while TTS init is still open, also
 * matches. Expressions uses the same bind at 2000ms and does not match.
 * @param {number} delay
 * @param {string} stack
 * @param {string} [entryFile] Live entry filename. Empty matches `index*.js` under the TTS directory.
 * @param {object} [hint]
 * @param {string} [hint.callbackName]
 * @param {string} [hint.callbackSource]
 * @param {boolean} [hint.ttsInitializing] `#tts_enabled` is in the document and `#tts_audio` is not yet.
 * @returns {boolean}
 */
export function isTtsWorkerInterval(delay, stack, entryFile = '', hint = {}) {
    const text = String(stack || '');
    const info = hint && typeof hint === 'object' ? hint : {};
    const callbackName = String(info.callbackName || '');
    if (Number(delay) !== 1000) {
        return false;
    }
    if (text.includes('onGenerationStarted') || text.includes('onPeriodic') || callbackName === 'onPeriodicMessageGenerationTick') {
        return false;
    }
    if (callbackName === 'bound update' || (callbackName === 'update' && String(info.callbackSource || '').includes('[native code]'))) {
        return true;
    }
    const source = String(info.callbackSource || '');
    if (info.ttsInitializing && source.includes('[native code]')) {
        return true;
    }
    const file = String(entryFile || '').split(/[\\/]/).pop();
    if (file) {
        return text.includes(`/tts/${file}`);
    }
    return /\/extensions\/tts\/index[^/?#\s'") ]*/.test(text);
}

/**
 * TauriTavern assigns `audioElement.onended` instead of adding an `ended`
 * listener. Wrap the prototype setter and keep the browser's own setter.
 * @param {object} proto
 * @param {function(object, Function): void} onListener
 * @returns {boolean}
 */
export function installOnEndedSetter(proto, onListener) {
    let owner = proto;
    let desc = null;
    while (owner) {
        const found = Object.getOwnPropertyDescriptor(owner, 'onended');
        if (found?.get && found?.set) {
            desc = found;
            break;
        }
        owner = Object.getPrototypeOf(owner);
    }
    if (!desc || !owner || !desc.configurable) {
        return false;
    }
    const get = desc.get;
    const set = desc.set;
    Object.defineProperty(owner, 'onended', {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
            return get.call(this);
        },
        set(listener) {
            set.call(this, listener);
            if (typeof listener === 'function') {
                onListener(this, listener);
            }
        },
    });
    return true;
}

/**
 * Short stack snippet for the settings line when the worker timer was not the one we saw.
 * @param {string} stack
 * @returns {string}
 */
export function workerMissReason(stack) {
    const text = String(stack || '').replace(/\s+/g, ' ').trim();
    if (!text) {
        return 'stack empty';
    }
    const clipped = text.length > 110 ? `${text.slice(0, 109)}…` : text;
    return `stack ${clipped}`;
}
