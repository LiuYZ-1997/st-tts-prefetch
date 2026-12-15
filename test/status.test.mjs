import assert from 'node:assert/strict';
import test from 'node:test';
import { formatPrefetchStatus, noteQueueWait } from '../lib/tts-source.js';

test('status counts hits, misses, prefetches, and in-flight waits', () => {
    const state = {
        wrapped: 30,
        worker: false,
        workerReason: 'stack patchedSetInterval',
        last: 'prefetch',
        hedges: 3,
        retries: 0,
        hits: 0,
        misses: 0,
        prefetches: 4,
        streamed: 5,
        joins: 0,
        joinWaits: [],
        recent: [],
    };
    noteQueueWait(state, 'miss', 3100);
    noteQueueWait(state, 'join', 4200);
    noteQueueWait(state, 'hit', 12);
    noteQueueWait(state, 'miss', 80);
    noteQueueWait(state, 'hit', 4);
    noteQueueWait(state, 'join', 900);
    noteQueueWait(state, 'hit', 3);
    assert.equal(state.hits, 3);
    assert.equal(state.misses, 4);
    assert.equal(state.joins, 2);
    assert.deepEqual(state.joinWaits, [4200, 900]);
    assert.deepEqual(state.recent, ['4200j', '12h', '80m', '4h', '900j', '3h']);
    assert.equal(formatPrefetchStatus(state), [
        'hooks: 30 wrapped, worker: no (stack patchedSetInterval), last: prefetch, hedge: 3, retry: 0',
        'hit 3, miss 4, pre 4, join 2 (4200 900), stream 5',
        'recent: 4200j 12h 80m 4h 900j 3h',
    ].join('\n'));
});
