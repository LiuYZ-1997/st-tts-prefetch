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
 * The TTS worker is `setInterval(wrapper.update, 1000)` inside tts/index.js.
 * A later 1000ms timer in that file is only the streaming paragraph poll.
 * @param {number} delay
 * @param {string} stack
 * @returns {boolean}
 */
export function isTtsWorkerInterval(delay, stack) {
    const text = String(stack || '');
    return delay === 1000
        && text.includes('/tts/index.js')
        && !text.includes('onGenerationStarted')
        && !text.includes('onPeriodic');
}
