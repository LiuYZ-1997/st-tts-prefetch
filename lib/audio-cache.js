/**
 * One provider call per text/voice, replayable to the built-in queue.
 * The queue reads a response body once (`response.blob()`). Prefetch and the
 * later official call must share the synthesis, but each playback needs its own
 * body, so the cache stores the bytes and hands out a fresh Response.
 */

/**
 * @param {string|number} providerId
 * @param {string} text
 * @param {string|number} voiceId
 * @param {string} [voiceMapKey]
 * @returns {string}
 */
export function synthesisKey(providerId, text, voiceId, voiceMapKey) {
    return `${providerId}\u0000${voiceId}\u0000${voiceMapKey ?? ''}\u0000${text}`;
}

/**
 * @param {function(): Promise<any>} factory Must perform the provider call
 * @returns {Promise<{kind: string, blob?: Blob, type?: string, value?: string, chunks?: any[]}>}
 */
export async function materializeProviderResult(factory) {
    const result = await factory();
    return packValue(result);
}

/**
 * Audio the queue can play. Empty bodies and non-audio HTTP payloads are not usable.
 * @param {{kind?: string, blob?: Blob, type?: string, value?: any, chunks?: any[]}} packed
 * @returns {boolean}
 */
export function isValidPackedAudio(packed) {
    if (!packed || typeof packed !== 'object') {
        return false;
    }
    if (packed.kind === 'blob') {
        const blob = packed.blob;
        if (!blob || !(blob.size > 0)) {
            return false;
        }
        const type = String(packed.type || blob.type || '').toLowerCase();
        if (!type || type.startsWith('audio/') || type.startsWith('application/octet-stream')) {
            return true;
        }
        return false;
    }
    if (packed.kind === 'string') {
        return Boolean(String(packed.value || '').trim());
    }
    if (packed.kind === 'chunks') {
        return (packed.chunks || []).some(chunk => isValidPackedAudio(chunk));
    }
    if (packed.kind === 'raw') {
        return packed.value != null && packed.value !== '';
    }
    return false;
}

/**
 * Pack a provider return value, rejecting HTTP errors and empty audio.
 * @param {any} result
 * @returns {Promise<{ok: true, packed: any} | {ok: false, reason: string}>}
 */
export async function takeProviderAudio(result) {
    if (result && typeof result.ok === 'boolean' && typeof result.status === 'number' && !result.ok) {
        return { ok: false, reason: `HTTP ${result.status}` };
    }
    const packed = await packValue(result);
    if (!isValidPackedAudio(packed)) {
        return { ok: false, reason: 'empty audio' };
    }
    return { ok: true, packed };
}

async function packValue(result) {
    if (result && typeof result[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        for await (const chunk of result) {
            chunks.push(await packScalar(chunk));
        }
        return { kind: 'chunks', chunks };
    }
    return packScalar(result);
}

/**
 * @param {any} result
 */
async function packScalar(result) {
    if (typeof result === 'string') {
        if (typeof fetch === 'function' && /^(blob:|data:|https?:)/i.test(result)) {
            try {
                const response = await fetch(result);
                if (response.ok) {
                    const blob = await response.blob();
                    return { kind: 'blob', blob, type: blob.type || response.headers.get('Content-Type') || '' };
                }
            } catch {
                // Fall through and replay the original string.
            }
        }
        return { kind: 'string', value: result };
    }
    if (result && typeof result.blob === 'function') {
        const blob = await result.blob();
        const headerType = typeof result.headers?.get === 'function' ? result.headers.get('Content-Type') : '';
        return { kind: 'blob', blob, type: blob.type || headerType || '' };
    }
    return { kind: 'raw', value: result };
}

/**
 * @param {{kind: string, blob?: Blob, type?: string, value?: any, chunks?: any[]}} packed
 * @param {number} epoch Stamped onto played blobs so a cancelled generation can be dropped
 * @returns {any}
 */
export function replayPacked(packed, epoch) {
    if (!packed) {
        throw new Error('TTS prefetch cache was empty');
    }
    if (packed.kind === 'chunks') {
        const chunks = packed.chunks || [];
        return (async function* replayChunks() {
            for (const chunk of chunks) {
                yield replayScalar(chunk, epoch);
            }
        })();
    }
    return replayScalar(packed, epoch);
}

/**
 * @param {{kind: string, blob?: Blob, type?: string, value?: any}} packed
 * @param {number} epoch
 */
function replayScalar(packed, epoch) {
    if (packed.kind === 'blob' && packed.blob) {
        return responseFromBlob(packed.blob, packed.type || packed.blob.type || '', epoch);
    }
    if (packed.kind === 'string') {
        return packed.value;
    }
    return packed.value;
}

/**
 * @param {Blob} blob
 * @param {string} type
 * @param {number} epoch
 * @returns {Response}
 */
export function responseFromBlob(blob, type, epoch) {
    const contentType = type || blob.type || '';
    const copy = blob.slice(0, blob.size, contentType || undefined);
    const response = new Response(copy, contentType ? { headers: { 'Content-Type': contentType } } : undefined);
    const read = response.blob.bind(response);
    response.blob = async () => {
        const out = await read();
        Object.defineProperty(out, '__ttsPrefetchEpoch', { value: epoch, enumerable: false });
        return out;
    };
    return response;
}

/**
 * Call the saved `generateTts`. The bypass flag covers only the synchronous
 * start of that call, so a provider that immediately calls `this.generateTts`
 * does not recurse through the wrapper. The flag is down before the network
 * await, so the queue can still join the in-flight request instead of paying
 * for a second one.
 * @param {object} provider
 * @param {Function} original
 * @param {string} text
 * @param {string|number} voiceId
 * @param {string} [voiceMapKey]
 */
export async function invokeProviderGenerate(provider, original, text, voiceId, voiceMapKey) {
    provider.__ttsPrefetchBypass = true;
    try {
        const pending = original.call(provider, text, voiceId, voiceMapKey);
        provider.__ttsPrefetchBypass = false;
        return await pending;
    } finally {
        provider.__ttsPrefetchBypass = false;
    }
}

/**
 * @param {object} provider
 * @returns {boolean}
 */
export function providerGenerateBypassed(provider) {
    return Boolean(provider && provider.__ttsPrefetchBypass);
}

export function createSynthesisCache() {
    /** @type {Map<string, {promise: Promise<any>, epoch: number}>} */
    const entries = new Map();
    /** @type {Set<Promise<any>>} */
    const pending = new Set();
    let epoch = 1;

    return {
        get epoch() {
            return epoch;
        },
        get pendingCount() {
            return pending.size;
        },
        /**
         * Drop every unused result. In-flight provider calls are not aborted
         * (the provider API does not take a cancel token) and are not reused.
         */
        cancel() {
            epoch += 1;
            entries.clear();
        },
        has(key) {
            const existing = entries.get(key);
            return Boolean(existing && existing.epoch === epoch);
        },
        /**
         * True when this epoch already started the request and it has not settled.
         * @param {string} key
         * @returns {boolean}
         */
        isPending(key) {
            const existing = entries.get(key);
            if (!existing || existing.epoch !== epoch) {
                return false;
            }
            return pending.has(existing.promise);
        },
        /**
         * Start `factory` once per key for this epoch.
         * `factory` returns a packed audio value (see `materializeProviderResult`).
         * @param {string} key
         * @param {function(): Promise<any>} factory
         * @returns {Promise<any>}
         */
        start(key, factory) {
            const existing = entries.get(key);
            if (existing && existing.epoch === epoch) {
                return existing.promise;
            }
            const startedEpoch = epoch;
            const promise = Promise.resolve().then(factory);
            pending.add(promise);
            promise.then(
                () => pending.delete(promise),
                () => pending.delete(promise),
            );
            // A background paragraph can fail before the queue awaits it.
            // Mark the rejection handled without hiding it from that later await.
            promise.catch(() => {});
            entries.set(key, { promise, epoch: startedEpoch });
            return promise;
        },
    };
}
