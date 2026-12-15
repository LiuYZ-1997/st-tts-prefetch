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

import { planWholeMessageSplit } from './text-prep.js';
import {
    createSynthesisCache,
    materializeProviderResult,
    replayPacked,
    responseFromBlob,
    synthesisKey,
} from './audio-cache.js';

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

    function providerKey(provider, item) {
        return synthesisKey(idOf(provider), item.text, item.voiceId, item.voiceMapKey ?? '');
    }

    function startSynthesis(provider, item, callOriginal, epochAtStart) {
        if (cache.epoch !== epochAtStart) {
            return null;
        }
        const key = providerKey(provider, item);
        if (!cache.has(key)) {
            log('synthesize', item.text);
        }
        return cache.start(key, () => materializeProviderResult(
            () => callOriginal(item.text, item.voiceId, item.voiceMapKey),
        ));
    }

    /**
     * @param {object[]} upcoming
     */
    async function fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart) {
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
            startSynthesis(provider, item, callOriginal, epochAtStart);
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
        } = request;

        const epochAtStart = cache.epoch;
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
        const currentPromise = startSynthesis(provider, synthesizedCurrent, callOriginal, epochAtStart);
        await fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart);
        if (!currentPromise) {
            return cancelledAudio(epochAtStart);
        }

        const packed = await currentPromise;
        if (cache.epoch === epochAtStart) {
            await fill(provider, upcoming, limit, callOriginal, resolveVoice, epochAtStart);
        }
        return replayPacked(packed, epochAtStart);
    }

    return {
        onGenerate,
        cancel() {
            cache.cancel();
            log('cancel');
        },
        get epoch() {
            return cache.epoch;
        },
    };
}
