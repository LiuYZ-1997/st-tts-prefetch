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
