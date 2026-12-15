import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequestSlots, shouldHedge, withHedge } from '../lib/hedge.js';

function wav(text) {
    return new Response(new Blob([text], { type: 'audio/wav' }), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
    });
}

async function audioText(packed) {
    return packed.blob.text();
}

function openSlots(concurrency) {
    return createRequestSlots(() => concurrency);
}

test('a stalled request is hedged and the first valid audio is kept', async () => {
    let releaseSlow;
    const slow = new Promise(resolve => {
        releaseSlow = resolve;
    });
    const events = [];
    let calls = 0;
    const pending = withHedge({
        timeoutMs: 40,
        acquire: openSlots(3).acquire,
        onExtra: (kind) => events.push(kind),
        call: () => {
            calls += 1;
            if (calls === 1) {
                return slow;
            }
            return Promise.resolve(wav('fresh'));
        },
    });
    const packed = await pending;
    assert.equal(await audioText(packed), 'fresh');
    assert.deepEqual(events, ['hedge']);
    assert.equal(calls, 2);
    releaseSlow(wav('stale'));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await audioText(packed), 'fresh');
    assert.equal(calls, 2);
});

test('a rejection, HTTP error, or empty audio is retried once immediately', async () => {
    const failures = [
        () => {
            throw new Error('HTTP 500');
        },
        () => new Response('nope', { status: 500, headers: { 'Content-Type': 'text/plain' } }),
        () => new Response(new Blob([], { type: 'audio/wav' }), {
            status: 200,
            headers: { 'Content-Type': 'audio/wav' },
        }),
    ];
    for (const fail of failures) {
        const events = [];
        let calls = 0;
        const started = Date.now();
        const packed = await withHedge({
            timeoutMs: 5000,
            acquire: openSlots(2).acquire,
            onExtra: (kind) => events.push(kind),
            call: () => {
                calls += 1;
                if (calls === 1) {
                    return fail();
                }
                return wav('ok');
            },
        });
        assert.equal(await audioText(packed), 'ok');
        assert.deepEqual(events, ['retry']);
        assert.equal(calls, 2);
        assert.ok(Date.now() - started < 1000);
    }

    let calls = 0;
    await assert.rejects(() => withHedge({
        timeoutMs: 5000,
        acquire: openSlots(2).acquire,
        call: () => {
            calls += 1;
            throw new Error('HTTP 500');
        },
    }), /HTTP 500/);
    assert.equal(calls, 2);
});

test('the slower response is ignored after valid audio wins', async () => {
    let releaseSlow;
    const slow = new Promise(resolve => {
        releaseSlow = resolve;
    });
    let calls = 0;
    const packed = await withHedge({
        timeoutMs: 30,
        acquire: openSlots(2).acquire,
        call: () => {
            calls += 1;
            if (calls === 1) {
                return slow.then(() => wav('later'));
            }
            return Promise.resolve(wav('winner'));
        },
    });
    assert.equal(await audioText(packed), 'winner');
    releaseSlow();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(await audioText(packed), 'winner');
    assert.equal(calls, 2);
});

test('a slow median skips the hedge and an error is still retried', async () => {
    assert.equal(shouldHedge([20000], 12000), true);
    assert.equal(shouldHedge([20000, 18000], 12000), true);
    assert.equal(shouldHedge([15000, 18000, 20000], 12000), false);
    assert.equal(shouldHedge([3000, 68000, 5000], 12000), true);
    assert.equal(shouldHedge([100, 200, 150, 180], 12000), true);

    let calls = 0;
    let release;
    const hung = new Promise(resolve => {
        release = resolve;
    });
    const events = [];
    const pending = withHedge({
        timeoutMs: 30,
        acquire: openSlots(2).acquire,
        allowHedge: () => false,
        onExtra: (kind) => events.push(kind),
        call: () => {
            calls += 1;
            return hung;
        },
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(calls, 1);
    assert.deepEqual(events, []);
    release(wav('late'));
    assert.equal(await audioText(await pending), 'late');

    calls = 0;
    const retried = await withHedge({
        timeoutMs: 5000,
        acquire: openSlots(2).acquire,
        allowHedge: () => false,
        onExtra: (kind) => events.push(kind),
        call: () => {
            calls += 1;
            if (calls === 1) {
                throw new Error('HTTP 500');
            }
            return wav('ok');
        },
    });
    assert.equal(await audioText(retried), 'ok');
    assert.equal(calls, 2);
    assert.deepEqual(events, ['retry']);
});

test('extra in-flight requests stop at concurrency plus one', async () => {
    const slots = createRequestSlots(() => 2);
    const releaseA = await slots.acquire(false);
    const releaseB = await slots.acquire(false);
    let thirdGranted = false;
    const third = slots.acquire(false).then(release => {
        thirdGranted = true;
        return release;
    });
    const releaseExtra = await slots.acquire(true);
    let secondExtra = false;
    const extra2 = slots.acquire(true).then(release => {
        secondExtra = true;
        return release;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(slots.used, 3);
    assert.equal(thirdGranted, false);
    assert.equal(secondExtra, false);
    releaseExtra();
    const releaseE2 = await extra2;
    assert.equal(secondExtra, true);
    assert.equal(thirdGranted, false);
    assert.equal(slots.used, 3);
    releaseA();
    releaseB();
    releaseE2();
    const releaseC = await third;
    releaseC();
    assert.equal(slots.used, 0);
});
