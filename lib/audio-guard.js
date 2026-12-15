/**
 * Drop audio the built-in queue tries to play after the user stopped,
 * swiped, or switched chats. Only blobs this extension stamped are filtered,
 * so unrelated audio jobs keep their normal path.
 */

/**
 * @param {{audioBlob?: Blob}|null|undefined} job
 * @param {number} currentEpoch
 * @returns {boolean}
 */
export function shouldDropAudioJob(job, currentEpoch) {
    const epoch = job?.audioBlob?.__ttsPrefetchEpoch;
    return typeof epoch === 'number' && epoch !== currentEpoch;
}

/**
 * Patch one queue array (the TTS module's `audioJobQueue`), not `Array.prototype`.
 * @param {any[]} queue
 * @param {function(): number} getEpoch
 * @param {function(): void} [onAccepted] Called when a job is actually queued
 */
export function armAudioQueue(queue, getEpoch, onAccepted) {
    if (!queue || queue.__ttsPrefetchArmed || typeof queue.push !== 'function') {
        return;
    }
    const original = queue.push;
    queue.push = function patchedPush(...items) {
        const kept = items.filter(item => !shouldDropAudioJob(item, getEpoch()));
        if (kept.length === 0) {
            return this.length;
        }
        const result = original.apply(this, kept);
        onAccepted?.();
        return result;
    };
    Object.defineProperty(queue, '__ttsPrefetchArmed', { value: true });
}
