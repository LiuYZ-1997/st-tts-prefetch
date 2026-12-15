/**
 * Decides what the built-in TTS queue's `generateTts` call should return.
 *
 * The queue itself stays in charge of order and playback. This controller only:
 * - turns one whole-message call into paragraph calls when paragraph narration is off
 * - starts the next paragraphs' provider calls before the queue asks for them
 * - returns the cached bytes when the queue catches up, so the provider is not billed twice
 *
 * Provider calls already running when the user stops are not aborted. Their audio is
 * tagged with the old epoch and the playback guard drops it.
 */

import { planLineSplit, planWholeMessageSplit } from './text-prep.js';
import {
    createSynthesisCache,
    replayPacked,
    responseFromBlob,
    synthesisKey,
} from './audio-cache.js';
import { createRequestSlots, HEDGE_DURATION_WINDOW, shouldHedge, withHedge } from './hedge.js';

const providerIds = new WeakMap();
let nextProviderId = 1;

/**
 * @param {object} provider
 * @returns {number}
 */
function idOf(provider) {
    if (!providerIds.has(provider)) {
        providerIds.set(provider, nextProviderId++);
    }
    return providerIds.get(provider);
}

/**
 * @param {number} value
 * @returns {number}
 */
export function clampConcurrency(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return 2;
    }
    return Math.min(4, Math.max(1, Math.floor(parsed)));
}

/**
 * @param {{log?: function}} [options]
 */
export function createPrefetchController(options = {}) {
    const cache = createSynthesisCache();
    const expandedJobs = new WeakSet();
    const log = (...args) => options.log?.(...args);
    let activeConcurrency = 2;
    let hedgeMs = 12000;
    const slots = createRequestSlots(() => activeConcurrency);
    /** @type {number[]} */
    const requestDurations = [];

    function providerKey(provider, item) {
        return synthesisKey(idOf(provider), item.text, item.voiceId, item.voiceMapKey ?? '');
    }

    function startSynthesis(provider, item, callOriginal, epochAtStart, role) {
        if (cache.epoch !== epochAtStart) {
            return null;
        }
        const key = providerKey(provider, item);
        if (cache.has(key)) {
            log('cache hit', item.text);
        } else if (role === 'stream') {
            log('stream', item.text);
        } else {
            log(role === 'upcoming' ? 'prefetch' : 'synthesize', item.text);
        }
        return cache.start(key, () => withHedge({
            call: () => callOriginal(item.text, item.voiceId, item.voiceMapKey),
            timeoutMs: hedgeMs,
            acquire: extra => slots.acquire(extra),
            cancelled: () => cache.epoch !== epochAtStart,
            allowHedge: () => shouldHedge(requestDurations, hedgeMs),
            onDuration: (ms) => {
                requestDurations.push(ms);
                if (requestDurations.length > HEDGE_DURATION_WINDOW) {
                    requestDurations.shift();
                }
            },
            onExtra: (kind) => log(kind, item.text),
        }));
    }

    /**
     * Paragraph jobs sit in the queue as raw lines. The built-in worker spends
     * one turn converting a line into a segment and only calls `generateTts`
     * on a later turn, which is the audible gap. Writing `segmentText` now
     * makes that later turn speak immediately.
     * @param {object[]} queue
     * @param {function} expandJob
     */
    async function promoteRawJobs(queue, expandJob, lineSplit = true) {
        if (!Array.isArray(queue) || typeof expandJob !== 'function') {
            return;
        }
        for (let index = 0; index < queue.length; index++) {
            const job = queue[index];
            if (!job || (job.segmentText && job.segmentType)) {
                continue;
            }
            let pieces = [];
            try {
                pieces = await expandJob(job);
            } catch (error) {
                log('skip upcoming job', error);
                continue;
            }
            let usable = (pieces || []).filter(piece => piece?.text && String(piece.text).trim());
            if (!usable.length) {
                continue;
            }
            if (lineSplit) {
                let lineParts = null;
                try {
                    lineParts = await planLineSplit(job, usable.map(piece => piece.text).join(' '), expandJob);
                } catch (error) {
                    log('line split failed', error);
                }
                if (lineParts) {
                    usable = lineParts.map(text => ({ text, name: job.name, segmentType: 'other' }));
                    log('split upcoming lines', usable.length);
                }
            }
            if (usable.length === 1) {
                job.segmentType = usable[0].segmentType || 'other';
                job.segmentText = usable[0].text;
                expandedJobs.add(job);
                continue;
            }
            const replacements = usable.map(piece => ({
                name: piece.name || job.name,
                segmentType: piece.segmentType || 'other',
                segmentText: piece.text,
                is_user: job.is_user,
                mes: job.mes,
                extra: job.extra,
                id: job.id ?? null,
                manual: Boolean(job.manual),
            }));
            for (const replacement of replacements) {
                expandedJobs.add(replacement);
            }
            queue.splice(index, 1, ...replacements);
            index += replacements.length - 1;
        }
    }

    /**
     * @param {object[]} upcoming
     * @param {'upcoming'|'stream'} [role]
     * @param {function(Promise<any>): void} [onStarted]
     */
    async function fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart, role = 'upcoming', onStarted) {
        for (const candidate of upcoming) {
            if (cache.epoch !== epochAtStart) {
                return;
            }
            if (!candidate?.text || !String(candidate.text).trim()) {
                continue;
            }
            let item = candidate;
            if (item.voiceId == null || item.voiceId === '') {
                if (cache.pendingCount >= limit) {
                    return;
                }
                const resolved = resolveVoice ? await resolveVoice(item) : null;
                if (cache.epoch !== epochAtStart) {
                    return;
                }
                if (!resolved || resolved.voiceId == null || resolved.voiceId === '') {
                    continue;
                }
                item = {
                    ...item,
                    voiceId: resolved.voiceId,
                    voiceMapKey: resolved.voiceMapKey ?? item.voiceMapKey ?? '',
                };
            }
            const key = providerKey(provider, item);
            if (cache.has(key)) {
                continue;
            }
            if (cache.pendingCount >= limit) {
                return;
            }
            const promise = startSynthesis(provider, item, callOriginal, epochAtStart, role);
            if (promise && onStarted) {
                onStarted(promise);
            }
        }
    }

    async function collectUpcoming(jobs, expandJob, maxPieces) {
        /** @type {object[]} */
        const list = [];
        if (!expandJob || !jobs?.length || maxPieces <= 0) {
            return list;
        }
        for (const job of jobs) {
            let pieces = [];
            try {
                pieces = await expandJob(job);
            } catch (error) {
                log('skip upcoming job', error);
                continue;
            }
            for (const piece of pieces || []) {
                if (!piece?.text || !String(piece.text).trim()) {
                    continue;
                }
                list.push(piece);
                if (list.length >= maxPieces) {
                    return list;
                }
            }
        }
        return list;
    }

    function cancelledAudio(epochAtStart) {
        return responseFromBlob(new Blob([], { type: 'audio/wav' }), 'audio/wav', epochAtStart);
    }

    /**
     * @param {object} request
     * @returns {Promise<any>}
     */
    async function onGenerate(request) {
        const queuedAt = Date.now();
        const {
            provider,
            text,
            voiceId,
            voiceMapKey,
            callOriginal,
            concurrency,
            narrateByParagraphs,
            multiVoice,
            allowName2Display,
            charName,
            stashText,
            queue,
            currentJob,
            expandJob,
            resolveVoice,
            rvcEnabled,
            translatedOnly,
        } = request;
        const lineSplitAllowed = !rvcEnabled && !multiVoice && !translatedOnly;

        activeConcurrency = clampConcurrency(concurrency);
        hedgeMs = Number(request.hedgeMs) > 0 ? Number(request.hedgeMs) : 12000;
        const epochAtStart = cache.epoch;
        if (narrateByParagraphs) {
            await promoteRawJobs(queue, expandJob, lineSplitAllowed);
            if (cache.epoch !== epochAtStart) {
                return cancelledAudio(epochAtStart);
            }
        }
        const limit = clampConcurrency(concurrency);
        const current = {
            text,
            voiceId,
            voiceMapKey: voiceMapKey ?? '',
        };

        let parts = null;
        const jobAlreadySplit = currentJob && expandedJobs.has(currentJob);
        if (!narrateByParagraphs && !rvcEnabled && !jobAlreadySplit && typeof stashText === 'string' && queue) {
            parts = planWholeMessageSplit({
                stash: stashText,
                spokenText: text,
                charName,
                allowName2Display,
                multiVoice,
            });
        }
        if (!parts && lineSplitAllowed && !jobAlreadySplit && currentJob && Array.isArray(queue) && typeof expandJob === 'function') {
            try {
                parts = await planLineSplit(currentJob, text, expandJob);
            } catch (error) {
                log('line split failed', error);
                parts = null;
            }
            if (cache.epoch !== epochAtStart) {
                return cancelledAudio(epochAtStart);
            }
            if (parts) {
                log('split current lines', parts.length);
            }
        }

        const priorQueue = Array.isArray(queue) ? queue.slice() : [];
        /** @type {object[]} */
        let synthesizedCurrent = current;

        if (parts && parts.length > 1) {
            if (currentJob) {
                expandedJobs.add(currentJob);
            }
            if (cache.epoch === epochAtStart && Array.isArray(queue)) {
                const name = charName || currentJob?.name || '';
                const jobs = parts.slice(1).map(part => ({
                    name,
                    segmentType: 'other',
                    segmentText: part,
                    is_user: currentJob?.is_user,
                    mes: currentJob?.mes ?? stashText,
                    extra: currentJob?.extra,
                    id: currentJob?.id ?? null,
                    manual: Boolean(currentJob?.manual),
                }));
                for (const job of jobs) {
                    expandedJobs.add(job);
                }
                queue.unshift(...jobs);
                log('inject paragraphs', jobs.length);
            }
            synthesizedCurrent = {
                text: parts[0],
                voiceId,
                voiceMapKey: voiceMapKey ?? '',
            };
        }

        if (cache.epoch !== epochAtStart) {
            return cancelledAudio(epochAtStart);
        }

        const splitRest = parts && parts.length > 1
            ? parts.slice(1).map(part => ({
                text: part,
                voiceId,
                voiceMapKey: voiceMapKey ?? '',
                name: charName,
                segmentType: 'other',
            }))
            : [];
        const room = Math.max(limit * 2, limit + 1);
        const fromQueue = await collectUpcoming(
            priorQueue,
            expandJob,
            Math.max(0, room - splitRest.length),
        );
        if (cache.epoch !== epochAtStart) {
            return cancelledAudio(epochAtStart);
        }

        const upcoming = [...splitRest, ...fromQueue];
        const currentKey = providerKey(provider, synthesizedCurrent);
        const hadEntry = cache.has(currentKey);
        const wasPending = cache.isPending(currentKey);
        const currentPromise = startSynthesis(provider, synthesizedCurrent, callOriginal, epochAtStart, 'current');
        await fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart);
        if (!currentPromise) {
            return cancelledAudio(epochAtStart);
        }

        const packed = await currentPromise;
        if (cache.epoch === epochAtStart) {
            const kind = !hadEntry ? 'miss' : (wasPending ? 'join' : 'hit');
            log('queue-wait', kind, Math.max(0, Date.now() - queuedAt));
        }
        if (cache.epoch === epochAtStart) {
            await fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart);
        }
        return replayPacked(packed, epochAtStart);
    }

    /**
     * Start provider calls for paragraphs that are already final in a streaming
     * reply. Uses the same cache and concurrency cap as playback. Does not
     * touch the queue and does not count as the queue asking.
     * @param {object} request
     */
    async function prefetchPieces(request) {
        if (!request?.provider || !Array.isArray(request.pieces)) {
            return;
        }
        activeConcurrency = clampConcurrency(request.concurrency);
        hedgeMs = Number(request.hedgeMs) > 0 ? Number(request.hedgeMs) : 12000;
        const epochAtStart = cache.epoch;
        await fill(
            request.provider,
            request.pieces,
            activeConcurrency,
            request.callOriginal,
            request.resolveVoice,
            epochAtStart,
            'stream',
            (promise) => {
                if (typeof request.onSlotFree !== 'function') {
                    return;
                }
                promise.finally(() => {
                    if (cache.epoch !== epochAtStart) {
                        return;
                    }
                    try {
                        request.onSlotFree();
                    } catch (error) {
                        log('stream continue failed', error);
                    }
                });
            },
        );
    }

    return {
        onGenerate,
        prefetchPieces,
        cancel() {
            cache.cancel();
            log('cancel');
        },
        get epoch() {
            return cache.epoch;
        },
    };
}
