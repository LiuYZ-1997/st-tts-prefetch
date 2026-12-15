import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrefetchController } from '../lib/controller.js';
import { installOnEndedSetter, isTtsWorkerInterval, playbackKickAction, shouldKickPlayback, workerMissReason } from '../lib/playback-kick.js';

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Mini stand-in for TauriTavern's worker: one generateTts at a time, then the
 * audio queue plays in order. Synthesis is slower than playback, which is the
 * gap the built-in queue leaves when it waits for playback before the next request.
 */
test('playback stays ordered and the next paragraph is ready before the previous one ends', async () => {
    const synthMs = 80;
    const playMs = 40;
    const events = [];
    const startedAt = Date.now();
    const stamp = (name, detail) => events.push({ t: Date.now() - startedAt, name, detail });
    const calls = [];
    const controller = createPrefetchController();
    const provider = {};

    async function callOriginal(text) {
        calls.push({ text, at: Date.now() - startedAt });
        stamp('synth-start', text);
        await delay(synthMs);
        stamp('synth-end', text);
        return new Response(new Blob([text], { type: 'audio/wav' }));
    }

    const paragraphs = ['p1', 'p2', 'p3'];
    const audioQueue = [];
    let playing = false;

    async function pumpPlayer() {
        if (playing) {
            return;
        }
        const next = audioQueue.shift();
        if (!next) {
            return;
        }
        playing = true;
        stamp('play-start', next);
        await delay(playMs);
        stamp('play-end', next);
        playing = false;
        await pumpPlayer();
    }

    for (let index = 0; index < paragraphs.length; index++) {
        const text = paragraphs[index];
        const queue = paragraphs.slice(index + 1).map(mes => ({ mes, name: 'Bot' }));
        const result = await controller.onGenerate({
            provider,
            text,
            voiceId: 'v',
            voiceMapKey: 'Bot',
            concurrency: 2,
            narrateByParagraphs: true,
            queue,
            currentJob: { name: 'Bot', mes: text },
            callOriginal,
            expandJob: async job => [{ text: job.mes, name: 'Bot', segmentType: 'other' }],
            resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
        });
        const heard = await (await result.blob()).text();
        audioQueue.push(heard);
        stamp('queued', heard);
        void pumpPlayer();
    }

    await new Promise((resolve, reject) => {
        const timer = setInterval(() => {
            if (events.filter(event => event.name === 'play-end').length === 3) {
                clearInterval(timer);
                resolve();
            }
        }, 10);
        setTimeout(() => {
            clearInterval(timer);
            reject(new Error(`playback did not finish: ${JSON.stringify(events)}`));
        }, 2000);
    });

    const played = events.filter(event => event.name === 'play-start').map(event => event.detail);
    assert.deepEqual(played, ['p1', 'p2', 'p3']);

    const p2Start = calls.find(call => call.text === 'p2');
    const p1Play = events.find(event => event.name === 'play-start' && event.detail === 'p1');
    assert.ok(p2Start.at < p1Play.t, 'paragraph 2 must start synthesizing before paragraph 1 is audible');

    for (let index = 1; index < paragraphs.length; index++) {
        const previousEnd = events.find(event => event.name === 'play-end' && event.detail === paragraphs[index - 1]);
        const nextStart = events.find(event => event.name === 'play-start' && event.detail === paragraphs[index]);
        const gap = nextStart.t - previousEnd.t;
        assert.ok(gap < 25, `gap before ${paragraphs[index]} was ${gap}ms`);
    }

    assert.equal(calls.filter(call => call.text === 'p2').length, 1);
    assert.equal(calls.filter(call => call.text === 'p3').length, 1);
});

test('audio that arrives after the worker has looked is played by the kick, in order', () => {
    const audioQueue = [];
    const played = [];
    let processorReady = true;
    const audio = { paused: true, ended: false };

    function processAudio() {
        if (!processorReady || !audio.paused || audioQueue.length === 0) {
            return;
        }
        processorReady = false;
        audio.paused = false;
        audio.ended = false;
        played.push(audioQueue.shift());
    }

    function endedHandler() {
        processorReady = true;
        audio.paused = true;
        audio.ended = true;
        processAudio();
    }

    function workerTurnThenPush(name) {
        processAudio();
        audioQueue.push(name);
        if (shouldKickPlayback({
            audio,
            queueLength: audioQueue.length,
            processorReady,
            userPaused: false,
        })) {
            endedHandler();
        }
    }

    workerTurnThenPush('p1');
    assert.deepEqual(played, ['p1']);

    audio.paused = true;
    audio.ended = true;
    processorReady = true;
    workerTurnThenPush('p2');
    assert.deepEqual(played, ['p1', 'p2']);
    assert.equal(audioQueue.length, 0);
});

test('the first clip uses the worker timer when the ended handler does not exist yet', () => {
    const audio = { paused: true, ended: false };
    const ready = {
        audio,
        queueLength: 1,
        processorReady: true,
        userPaused: false,
    };
    assert.equal(shouldKickPlayback(ready), true);
    assert.equal(playbackKickAction({ ...ready, hasEndedHandler: false, hasWorker: true }), 'worker');
    assert.equal(playbackKickAction({ ...ready, hasEndedHandler: true, hasWorker: true }), 'ended');
    assert.equal(playbackKickAction({ ...ready, queueLength: 0, hasEndedHandler: true, hasWorker: true }), 'none');
    assert.equal(isTtsWorkerInterval(1000, 'at init (http://127.0.0.1:8000/scripts/extensions/tts/index.js:1573:5)'), true);
    assert.equal(isTtsWorkerInterval(1000, 'at onGenerationStarted (http://127.0.0.1:8000/scripts/extensions/tts/index.js:1249:9)'), false);
    assert.equal(isTtsWorkerInterval(5000, 'at init (/scripts/extensions/tts/index.js:1:1)'), false);
    const zh2 = 'at init (http://127.0.0.1:8000/scripts/extensions/tts/index-zh2.js:1633:5)';
    assert.equal(isTtsWorkerInterval(1000, zh2, 'index-zh2.js'), true);
    assert.equal(isTtsWorkerInterval(1000, 'at init (http://127.0.0.1:8000/scripts/extensions/tts/index.js:1633:5)', 'index-zh2.js'), false);
    assert.equal(isTtsWorkerInterval(1000, 'init@tauri://localhost/scripts/extensions/tts/index.js:1633:5', 'index.js'), true);
    assert.equal(workerMissReason(''), 'stack empty');
    const iosStack = 'patchedSetInterval@tauri://localhost/scripts/extensions/third-party/tts-prefetch/index.js:126:36 _k@tauri://localhost/script.js:1:1';
    assert.equal(isTtsWorkerInterval(1000, iosStack, 'index.js'), false);
    assert.equal(isTtsWorkerInterval(1000, iosStack, 'index.js', { callbackName: 'bound update' }), true);
    assert.equal(isTtsWorkerInterval(1000, iosStack, 'index.js', {
        ttsInitializing: true,
        callbackSource: 'function () { [native code] }',
    }), true);
    assert.equal(isTtsWorkerInterval(1000, iosStack, 'index.js', {
        ttsInitializing: true,
        callbackName: 'onPeriodicMessageGenerationTick',
        callbackSource: 'function () { [native code] }',
    }), false);
    assert.equal(isTtsWorkerInterval(1000, iosStack, 'index.js', {
        ttsInitializing: true,
        callbackSource: '() => {}',
    }), false);
    assert.equal(isTtsWorkerInterval(2000, 'at init (/scripts/extensions/expressions/index.js:1:1)', '', { callbackName: 'bound update' }), false);
});

test('the onended setter still stores the listener', () => {
    const proto = {};
    Object.defineProperty(proto, 'onended', {
        configurable: true,
        enumerable: true,
        get() {
            return this._ended;
        },
        set(value) {
            this._ended = value;
        },
    });
    const seen = [];
    assert.equal(installOnEndedSetter(proto, (element, listener) => seen.push([element.id, listener])), true);
    const audio = Object.create(proto);
    audio.id = 'tts_audio';
    const handler = () => {};
    audio.onended = handler;
    assert.equal(audio.onended, handler);
    assert.deepEqual(seen, [['tts_audio', handler]]);
    const preview = Object.create(proto);
    preview.id = 'other';
    const previewHandler = () => {};
    preview.onended = previewHandler;
    assert.equal(preview.onended, previewHandler);
});
