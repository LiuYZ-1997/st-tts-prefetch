import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrefetchController } from '../lib/controller.js';
import { expandTtsJob } from '../lib/text-prep.js';

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function responseFor(text) {
    return new Response(new Blob([text], { type: 'audio/wav' }));
}

async function textOf(value) {
    const blob = await value.blob();
    return blob.text();
}

test('paragraph mode prefetches the next line and does not bill it twice', async () => {
    const calls = [];
    let active = 0;
    let maxActive = 0;
    const controller = createPrefetchController();
    const provider = { separator: ' ... ' };
    async function callOriginal(text) {
        calls.push(text);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(40);
        active -= 1;
        return responseFor(text);
    }
    const settings = { pass_asterisks: false, narrate_dialogues_only: false, multi_voice_enabled: false };
    const queue = [
        { mes: '*nods* Second line', name: 'Bot' },
        { mes: 'Third line', name: 'Bot' },
    ];
    const first = await controller.onGenerate({
        provider,
        text: 'First line',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        narrateByParagraphs: true,
        multiVoice: false,
        allowName2Display: true,
        charName: 'Bot',
        queue,
        currentJob: { name: 'Bot', mes: 'First line' },
        callOriginal,
        expandJob: job => expandTtsJob(job, settings, { allowName2Display: true }),
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(first), 'First line');
    assert.equal(queue[0].segmentText, 'nods Second line');
    assert.equal(queue[0].segmentType, 'other');
    assert.equal(queue[1].segmentText, 'Third line');
    assert.deepEqual(calls.slice(0, 2), ['First line', 'nods Second line']);
    assert.equal(maxActive, 2);
    const thirdIndex = calls.indexOf('Third line');
    if (thirdIndex !== -1) {
        assert.ok(thirdIndex > calls.indexOf('First line'));
    }

    const second = await controller.onGenerate({
        provider,
        text: 'nods Second line',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        narrateByParagraphs: true,
        queue: [{ mes: 'Third line', name: 'Bot' }],
        currentJob: { name: 'Bot' },
        callOriginal,
        expandJob: job => expandTtsJob(job, settings, { allowName2Display: true }),
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(second), 'nods Second line');
    assert.equal(calls.filter(text => text === 'nods Second line').length, 1);
    assert.equal(calls.includes('Third line'), true);
    assert.ok(maxActive <= 2);
});

test('a whole message starts at paragraph 1 and injects the rest in order', async () => {
    const calls = [];
    const controller = createPrefetchController();
    const provider = {};
    const queue = [{ mes: 'later message', name: 'Bot' }];
    const currentJob = { name: 'Bot', mes: 'One.\n\nTwo.\n\nThree.', id: 4, manual: true };
    async function callOriginal(text) {
        calls.push(text);
        return responseFor(text);
    }
    const first = await controller.onGenerate({
        provider,
        text: 'One. Two. Three.',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        narrateByParagraphs: false,
        multiVoice: false,
        allowName2Display: true,
        charName: 'Bot',
        stashText: 'One.\n\nTwo.\n\nThree.',
        queue,
        currentJob,
        callOriginal,
        expandJob: async () => [],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(first), 'One.');
    assert.equal(calls.includes('One. Two. Three.'), false);
    assert.deepEqual(calls.slice(0, 2), ['One.', 'Two.']);
    assert.deepEqual(queue.map(job => job.segmentText), ['Two.', 'Three.', undefined]);
    assert.equal(queue[2].mes, 'later message');
    assert.equal(queue[0].id, 4);
    assert.equal(queue[0].manual, true);

    const second = await controller.onGenerate({
        provider,
        text: 'Two.',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        narrateByParagraphs: false,
        queue: queue.slice(1),
        currentJob: queue[0],
        callOriginal,
        expandJob: async job => (job.segmentText
            ? [{ text: job.segmentText, name: job.name, segmentType: job.segmentType }]
            : []),
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(second), 'Two.');
    assert.equal(calls.filter(text => text === 'Two.').length, 1);
    assert.equal(calls.includes('Three.'), true);
});

test('the same job is not split twice', async () => {
    const controller = createPrefetchController();
    const currentJob = { name: 'Bot', mes: 'One.\n\nTwo.' };
    const queue = [];
    async function callOriginal(text) {
        return responseFor(text);
    }
    const request = {
        provider: {},
        text: 'One. Two.',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        narrateByParagraphs: false,
        allowName2Display: true,
        charName: 'Bot',
        stashText: 'One.\n\nTwo.',
        queue,
        currentJob,
        callOriginal,
        expandJob: async () => [],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    };
    assert.equal(await textOf(await controller.onGenerate(request)), 'One.');
    assert.equal(queue.length, 1);
    await controller.onGenerate(request);
    assert.equal(queue.length, 1);
});

test('cancel discards prefetched audio and the next play calls the provider again', async () => {
    const calls = [];
    const controller = createPrefetchController();
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    async function callOriginal(text) {
        calls.push(text);
        await gate;
        return responseFor(text);
    }
    const pending = controller.onGenerate({
        provider: {},
        text: 'One',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        narrateByParagraphs: true,
        queue: [{ mes: 'Two', name: 'Bot' }],
        currentJob: { name: 'Bot' },
        callOriginal,
        expandJob: async job => [{ text: job.mes, name: 'Bot', segmentType: 'other' }],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    await delay(10);
    const epoch = controller.epoch;
    controller.cancel();
    release();
    const dropped = await pending;
    const blob = await dropped.blob();
    assert.equal(blob.__ttsPrefetchEpoch, epoch);
    assert.notEqual(blob.__ttsPrefetchEpoch, controller.epoch);

    await controller.onGenerate({
        provider: {},
        text: 'Two',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        narrateByParagraphs: true,
        queue: [],
        currentJob: { name: 'Bot' },
        callOriginal: async (text) => {
            calls.push(`again:${text}`);
            return responseFor(text);
        },
        expandJob: async () => [],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.deepEqual(calls, ['One', 'again:Two']);
});

test('a disabled upcoming voice is skipped without a provider call', async () => {
    const calls = [];
    const controller = createPrefetchController();
    const first = await controller.onGenerate({
        provider: {},
        text: 'Keep',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        narrateByParagraphs: true,
        queue: [
            { segmentText: 'Skip me', segmentType: 'other', name: 'Muted' },
            { segmentText: 'Next', segmentType: 'other', name: 'Bot' },
        ],
        currentJob: { name: 'Bot' },
        callOriginal: async (text) => {
            calls.push(text);
            return responseFor(text);
        },
        expandJob: async job => [{ text: job.segmentText, name: job.name, segmentType: job.segmentType }],
        resolveVoice: async (piece) => (piece.name === 'Muted' ? null : { voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(first), 'Keep');
    assert.deepEqual(calls.sort(), ['Keep', 'Next']);
});

test('a stalled paragraph is hedged once and in-flight calls stay at concurrency plus one', async () => {
    const logs = [];
    const controller = createPrefetchController({ log: (kind) => logs.push(kind) });
    let active = 0;
    let maxActive = 0;
    let alpha = 0;
    let releaseAlpha;
    const hung = new Promise(resolve => {
        releaseAlpha = resolve;
    });
    const calls = [];
    async function callOriginal(text, voiceId) {
        calls.push(`${text}:${voiceId}`);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
            if (text === 'Alpha') {
                alpha += 1;
                if (alpha === 1) {
                    await hung;
                    return responseFor('stale');
                }
                return responseFor('fresh');
            }
            await delay(80);
            return responseFor(text);
        } finally {
            active -= 1;
        }
    }
    const result = await controller.onGenerate({
        provider: {},
        text: 'Alpha',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        hedgeMs: 40,
        narrateByParagraphs: true,
        queue: [
            { segmentText: 'Beta', segmentType: 'other', name: 'Bot' },
            { segmentText: 'Gamma', segmentType: 'other', name: 'Bot' },
        ],
        currentJob: { name: 'Bot' },
        callOriginal,
        expandJob: async job => [{ text: job.segmentText, name: job.name, segmentType: job.segmentType }],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    assert.equal(await textOf(result), 'fresh');
    assert.equal(alpha, 2);
    assert.deepEqual(calls.filter(entry => entry.startsWith('Alpha')), ['Alpha:v', 'Alpha:v']);
    assert.equal(logs.includes('hedge'), true);
    assert.equal(calls.some(entry => entry.startsWith('Gamma')), false);
    assert.equal(maxActive, 3);
    releaseAlpha();
    await delay(20);
    assert.equal(alpha, 2);
});

test('a queue request records a miss, a join, or a hit', async () => {
    const events = [];
    const controller = createPrefetchController({ log: (...args) => events.push(args) });
    let releaseBeta;
    const betaGate = new Promise(resolve => {
        releaseBeta = resolve;
    });
    async function callOriginal(text) {
        if (text === 'Beta') {
            await betaGate;
        }
        return responseFor(text);
    }
    const request = {
        provider: {},
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 2,
        hedgeMs: 60000,
        narrateByParagraphs: true,
        callOriginal,
        expandJob: async job => [{ text: job.segmentText, name: job.name, segmentType: job.segmentType }],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    };
    await controller.onGenerate({
        ...request,
        text: 'Alpha',
        queue: [{ segmentText: 'Beta', segmentType: 'other', name: 'Bot' }],
        currentJob: { name: 'Bot' },
    });
    const firstWait = events.filter(entry => entry[0] === 'queue-wait');
    assert.equal(firstWait.length, 1);
    assert.equal(firstWait[0][1], 'miss');
    assert.equal(events.filter(entry => entry[0] === 'prefetch').length, 1);

    const joined = controller.onGenerate({
        ...request,
        text: 'Beta',
        queue: [],
        currentJob: { name: 'Bot' },
    });
    await delay(30);
    releaseBeta();
    await joined;
    const secondWait = events.filter(entry => entry[0] === 'queue-wait');
    assert.equal(secondWait[1][1], 'join');
    assert.ok(secondWait[1][2] >= 20);

    await controller.onGenerate({
        ...request,
        text: 'Beta',
        queue: [],
        currentJob: { name: 'Bot' },
    });
    const thirdWait = events.filter(entry => entry[0] === 'queue-wait');
    assert.equal(thirdWait[2][1], 'hit');
    assert.ok(thirdWait[2][2] < 50);
});

test('hedging stops once recent requests are slower than the timeout', async () => {
    const calls = [];
    const controller = createPrefetchController();
    async function callOriginal(text) {
        calls.push(text);
        await delay(70);
        return responseFor(text);
    }
    const base = {
        provider: {},
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        hedgeMs: 40,
        narrateByParagraphs: true,
        queue: [],
        currentJob: { name: 'Bot' },
        callOriginal,
        expandJob: async () => [],
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    };
    await controller.onGenerate({ ...base, text: 'Alpha' });
    await controller.onGenerate({ ...base, text: 'Beta' });
    await delay(40);
    const before = calls.length;
    await controller.onGenerate({ ...base, text: 'Gamma' });
    await delay(80);
    assert.ok(calls.filter(text => text === 'Alpha').length >= 2);
    assert.equal(calls.filter(text => text === 'Gamma').length, 1);
    assert.equal(calls.length, before + 1);
});

test('streaming prefetch stays inside the concurrency cap and the queue reuses it', async () => {
    const calls = [];
    const logs = [];
    let releaseFirst;
    const firstGate = new Promise(resolve => {
        releaseFirst = resolve;
    });
    const controller = createPrefetchController({
        log: (...args) => logs.push(args[0]),
    });
    const provider = {};
    async function callOriginal(text) {
        calls.push(text);
        if (text === 'Alpha') {
            await firstGate;
        }
        return responseFor(text);
    }
    const pieces = ['Alpha', 'Beta', 'Gamma'].map(text => ({
        text,
        voiceId: 'v',
        voiceMapKey: 'Bot',
    }));
    const request = {
        provider,
        pieces,
        concurrency: 1,
        hedgeMs: 60000,
        callOriginal,
        onSlotFree: () => controller.prefetchPieces(request),
    };
    await controller.prefetchPieces(request);
    await delay(0);
    assert.deepEqual(calls, ['Alpha']);
    releaseFirst();
    await delay(30);
    assert.deepEqual(calls, ['Alpha', 'Beta', 'Gamma']);
    const played = await controller.onGenerate({
        provider,
        text: 'Alpha',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        hedgeMs: 60000,
        narrateByParagraphs: true,
        queue: [],
        currentJob: { name: 'Bot' },
        callOriginal,
    });
    assert.equal(await textOf(played), 'Alpha');
    assert.equal(calls.filter(text => text === 'Alpha').length, 1);
    assert.equal(logs.filter(kind => kind === 'stream').length, 3);
    assert.equal(logs.includes('prefetch'), false);
});

test('a disabled voice is not synthesized during streaming prefetch', async () => {
    const calls = [];
    const controller = createPrefetchController();
    await controller.prefetchPieces({
        provider: {},
        pieces: [
            { text: 'Alpha', name: 'Bot' },
            { text: 'Beta', name: 'Bot' },
        ],
        concurrency: 4,
        hedgeMs: 60000,
        callOriginal: async (text) => {
            calls.push(text);
            return responseFor(text);
        },
        resolveVoice: async piece => (piece.text === 'Beta' ? null : { voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    await delay(20);
    assert.deepEqual(calls, ['Alpha']);
});

test('cancelling a stream drops the audio so a stopped reply is requested again', async () => {
    const calls = [];
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const controller = createPrefetchController();
    const provider = {};
    async function callOriginal(text) {
        calls.push(text);
        if (calls.length === 1) {
            await gate;
        }
        return responseFor(text);
    }
    await controller.prefetchPieces({
        provider,
        pieces: [{ text: 'Alpha', voiceId: 'v', voiceMapKey: 'Bot' }],
        concurrency: 1,
        hedgeMs: 60000,
        callOriginal,
    });
    await delay(0);
    controller.cancel();
    release();
    await delay(0);
    const played = await controller.onGenerate({
        provider,
        text: 'Alpha',
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 1,
        hedgeMs: 60000,
        narrateByParagraphs: true,
        queue: [],
        currentJob: { name: 'Bot' },
        callOriginal,
    });
    assert.equal(await textOf(played), 'Alpha');
    assert.equal(calls.filter(text => text === 'Alpha').length, 2);
});
