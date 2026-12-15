/**
 * One follow-up request when a synthesis stalls or fails.
 * generateTts does not take an abort signal, so the slower call is ignored.
 */

import { takeProviderAudio } from './audio-cache.js';

/**
 * @param {number} value
 * @returns {number} Seconds, 5–60, default 12
 */
export function clampHedgeSeconds(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return 12;
    }
    return Math.min(60, Math.max(5, Math.floor(parsed)));
}

/**
 * Primary calls stop at `concurrency`. One hedge or retry may use one more slot.
 * @param {function(): number} getConcurrency
 */
export function createRequestSlots(getConcurrency) {
    let used = 0;
    /** @type {function[]} */
    const primaryWaiters = [];
    /** @type {function[]} */
    const extraWaiters = [];

    function limit() {
        const value = Number(getConcurrency());
        if (!Number.isFinite(value) || value < 1) {
            return 1;
        }
        return Math.floor(value);
    }

    function release() {
        used = Math.max(0, used - 1);
        pump();
    }

    function pump() {
        const cap = limit();
        while (primaryWaiters.length && used < cap) {
            const grant = primaryWaiters.shift();
            used += 1;
            grant(release);
        }
        while (extraWaiters.length && used < cap + 1) {
            const grant = extraWaiters.shift();
            used += 1;
            grant(release);
        }
    }

    /**
     * @param {boolean} extra
     * @returns {Promise<function(): void>}
     */
    function acquire(extra) {
        return new Promise(grant => {
            (extra ? extraWaiters : primaryWaiters).push(grant);
            pump();
        });
    }

    return {
        acquire,
        get used() {
            return used;
        },
    };
}

/**
 * Call the provider once. If it rejects, returns an HTTP error, or returns
 * empty audio, try once more immediately. If it is still pending after
 * `timeoutMs`, start one duplicate and keep whichever comes back with valid
 * audio first. The other result is discarded.
 *
 * @param {object} options
 * @param {function(): Promise<any>} options.call
 * @param {number} options.timeoutMs
 * @param {function(boolean): Promise<function(): void>} options.acquire
 * @param {function(): boolean} [options.cancelled]
 * @param {function(string): void} [options.onExtra] `'hedge'` or `'retry'`
 * @param {function(number, function): function(): void} [options.schedule]
 * @returns {Promise<any>} Packed audio
 */
export function withHedge(options) {
    const call = options.call;
    const timeoutMs = options.timeoutMs;
    const acquire = options.acquire;
    const cancelled = options.cancelled || (() => false);
    const onExtra = options.onExtra || (() => {});
    const schedule = options.schedule || ((ms, fn) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
    });

    let settled = false;
    let followUpStarted = false;
    let primaryDone = false;
    let followUpDone = false;
    /** @type {Error|null} */
    let primaryError = null;
    /** @type {Error|null} */
    let followError = null;
    /** @type {function(any)|null} */
    let resolveDone = null;
    /** @type {function(Error)|null} */
    let rejectDone = null;
    const done = new Promise((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });

    let cancelTimer = () => {};
    function clearTimer() {
        cancelTimer();
        cancelTimer = () => {};
    }

    function win(packed) {
        if (settled) {
            return;
        }
        settled = true;
        clearTimer();
        resolveDone?.(packed);
    }

    function lose() {
        if (settled) {
            return;
        }
        if (!primaryDone || (followUpStarted && !followUpDone)) {
            return;
        }
        settled = true;
        clearTimer();
        rejectDone?.(followError || primaryError || new Error('empty audio'));
    }

    function startFollowUp(kind) {
        if (settled || followUpStarted || cancelled()) {
            return;
        }
        followUpStarted = true;
        clearTimer();
        void run(true, kind);
    }

    /**
     * @param {boolean} extra
     * @param {'hedge'|'retry'|null} kind
     */
    async function run(extra, kind) {
        let release = () => {};
        try {
            release = await acquire(extra);
            if (cancelled() || settled) {
                return;
            }
            if (kind) {
                onExtra(kind);
            }
            const result = await call();
            if (kind === 'retry' || kind === 'hedge') {
                followUpDone = true;
            } else {
                primaryDone = true;
            }
            const taken = await takeProviderAudio(result);
            if (!taken.ok) {
                throw new Error(taken.reason);
            }
            // A result that arrives after another call already won is ignored.
            win(taken.packed);
        } catch (error) {
            const wrapped = error instanceof Error ? error : new Error(String(error));
            if (kind === 'retry' || kind === 'hedge') {
                followUpDone = true;
                followError = wrapped;
            } else {
                primaryDone = true;
                primaryError = wrapped;
                startFollowUp('retry');
            }
            lose();
        } finally {
            release();
        }
    }

    cancelTimer = schedule(timeoutMs, () => {
        if (settled || followUpStarted || primaryDone || cancelled()) {
            return;
        }
        startFollowUp('hedge');
    });
    void run(false, null);
    return done;
}
