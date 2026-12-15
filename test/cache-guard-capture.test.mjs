import assert from 'node:assert/strict';
import test from 'node:test';
import { createSynthesisCache, invokeProviderGenerate, materializeProviderResult, providerGenerateBypassed, replayPacked, responseFromBlob } from '../lib/audio-cache.js';
import { armAudioQueue, shouldDropAudioJob } from '../lib/audio-guard.js';
import { captureTtsState, isTtsDebugSnapshot } from '../lib/capture.js';
import { shouldKickPlayback } from '../lib/playback-kick.js';
import {
    entryUrlFromPage,
    formatPrefetchStatus,
    manifestEntryFile,
    providerImportSpecifiers,
    resolveProviderModuleUrls,
    sourceSkipsIndentedCode,
    ttsEntryFromScriptSrc,
} from '../lib/tts-source.js';

test('a successful synthesis is shared and can be read twice', async () => {
    const cache = createSynthesisCache();
    let calls = 0;
    const factory = async () => {
        calls += 1;
        return { kind: 'blob', blob: new Blob(['one'], { type: 'audio/wav' }), type: 'audio/wav' };
    };
    const first = cache.start('k', factory);
    const second = cache.start('k', factory);
    assert.equal(first, second);
    const packed = await first;
    const a = await (await replayPacked(packed, cache.epoch).blob()).text();
    const b = await (await replayPacked(packed, cache.epoch).blob()).text();
    assert.equal(a, 'one');
    assert.equal(b, 'one');
    assert.equal(calls, 1);
});

test('a failed synthesis is not sent to the provider again', async () => {
    const cache = createSynthesisCache();
    let calls = 0;
    const factory = async () => {
        calls += 1;
        throw new Error('provider failed');
    };
    await assert.rejects(() => cache.start('k', factory));
    await assert.rejects(() => cache.start('k', factory));
    assert.equal(calls, 1);
});

test('cancel drops cached audio and the next request is a new call', async () => {
    const cache = createSynthesisCache();
    let calls = 0;
    const factory = async () => {
        calls += 1;
        return { kind: 'blob', blob: new Blob(['x'], { type: 'audio/wav' }), type: 'audio/wav' };
    };
    await cache.start('k', factory);
    const epoch = cache.epoch;
    cache.cancel();
    assert.notEqual(cache.epoch, epoch);
    await cache.start('k', factory);
    assert.equal(calls, 2);
});

test('stale audio jobs are not pushed onto the live queue', async () => {
    const queue = [];
    let epoch = 1;
    armAudioQueue(queue, () => epoch);
    const fresh = await responseFromBlob(new Blob(['a'], { type: 'audio/wav' }), 'audio/wav', 1).blob();
    const stale = await responseFromBlob(new Blob(['b'], { type: 'audio/wav' }), 'audio/wav', 1).blob();
    queue.push({ audioBlob: fresh, char: 'Bot' });
    epoch = 2;
    queue.push({ audioBlob: stale, char: 'Bot' });
    queue.push({ audioBlob: 'untagged-url', char: 'Bot' });
    assert.equal(queue.length, 2);
    assert.equal(await queue[0].audioBlob.text(), 'a');
    assert.equal(shouldDropAudioJob(queue[0], 2), true);
    assert.equal(shouldDropAudioJob({ audioBlob: 'untagged-url' }, 2), false);
});

test('debugTtsPlayback exposes the live queue arrays', () => {
    const ttsJobQueue = [{ mes: 'two' }];
    const audioJobQueue = [];
    const snapshot = {
        ttsJobQueue,
        audioJobQueue,
        currentTtsJob: { mes: 'one' },
        voiceMap: { Bot: 'voice' },
        ttsConfig: { enabled: true },
    };
    assert.equal(isTtsDebugSnapshot(snapshot), true);
    let stringify = JSON.stringify;
    let log = () => {};
    const captured = captureTtsState({
        debugFn() {
            log(stringify(snapshot));
        },
        stringify: JSON.stringify,
        setStringify(fn) {
            stringify = fn;
        },
        log,
        setLog(fn) {
            log = fn;
        },
    });
    assert.equal(captured.ttsJobQueue, ttsJobQueue);
    captured.ttsJobQueue.push({ mes: 'three' });
    assert.equal(ttsJobQueue.length, 2);
    assert.equal(stringify, JSON.stringify);
});

test('a circular snapshot is kept when JSON.stringify throws', () => {
    const snapshot = {
        ttsJobQueue: [{ mes: 'one' }],
        audioJobQueue: [],
        currentTtsJob: null,
        voiceMap: {},
        ttsConfig: { enabled: true },
    };
    snapshot.self = snapshot;
    let stringify = JSON.stringify;
    const captured = captureTtsState({
        debugFn() {
            stringify(snapshot);
        },
        stringify: JSON.stringify,
        setStringify(fn) {
            stringify = fn;
        },
        log: () => {},
        setLog() {},
    });
    assert.equal(captured, snapshot);
    assert.equal(stringify, JSON.stringify);
});

test('an async generator is replayed as a fresh iterator of responses', async () => {
    async function* gen() {
        yield new Response(new Blob(['a'], { type: 'audio/wav' }));
        yield new Response(new Blob(['b'], { type: 'audio/wav' }));
    }
    async function wrapper() {
        return gen();
    }
    const returned = await wrapper();
    assert.equal(typeof returned[Symbol.asyncIterator], 'function');
    const packed = await materializeProviderResult(() => gen());
    const replay = replayPacked(packed, 3);
    const texts = [];
    for await (const chunk of replay) {
        texts.push(await (await chunk.blob()).text());
    }
    assert.deepEqual(texts, ['a', 'b']);
});

test('playback is kicked only when the worker is idle and audio is waiting', () => {
    const paused = { paused: true, ended: true };
    const playing = { paused: false, ended: false };
    assert.equal(shouldKickPlayback({
        audio: paused,
        queueLength: 1,
        processorReady: true,
        userPaused: false,
    }), true);
    assert.equal(shouldKickPlayback({
        audio: playing,
        queueLength: 1,
        processorReady: true,
        userPaused: false,
    }), false);
    assert.equal(shouldKickPlayback({
        audio: paused,
        queueLength: 1,
        processorReady: false,
        userPaused: false,
    }), false);
    assert.equal(shouldKickPlayback({
        audio: paused,
        queueLength: 0,
        processorReady: true,
        userPaused: false,
    }), false);
    assert.equal(shouldKickPlayback({
        audio: paused,
        queueLength: 1,
        processorReady: true,
        userPaused: true,
    }), false);
});

test('provider discovery follows the built-in index imports', () => {
    const sillytavern = `
        import { MiniMaxTtsProvider } from './minimax.js';
        import { VolcengineTtsProvider } from './volcengine.js';
        text = text.replace(/\`\`\`.*?\`\`\`/gs, '').trim();
    `;
    const tauri = `
        import { GrokTtsProvider } from './grok.js';
        import { MimoTtsProvider } from './mimo.js';
        text = text.replace(/^\\s{4}.*$/gm, '').trim();
    `;
    assert.deepEqual(providerImportSpecifiers(sillytavern), ['./minimax.js', './volcengine.js']);
    assert.equal(sourceSkipsIndentedCode(sillytavern), false);
    assert.deepEqual(providerImportSpecifiers(tauri), ['./grok.js', './mimo.js']);
    assert.equal(sourceSkipsIndentedCode(tauri), true);
});

test('a renamed TTS entry resolves suffixed provider files and is not imported', () => {
    const entry = 'http://127.0.0.1:8000/scripts/extensions/tts/index-zh2.js';
    const source = `
        import { EdgeTtsProvider } from './edge-zh2.js';
        import { OpenAICompatibleTtsProvider } from './openai-compatible-zh2.js';
        import { something } from '../../../script.js';
    `;
    assert.equal(manifestEntryFile({ js: 'index-zh2.js' }), 'index-zh2.js');
    assert.equal(ttsEntryFromScriptSrc(entry)?.file, 'index-zh2.js');
    const urls = resolveProviderModuleUrls(entry, source);
    assert.deepEqual(urls, [
        'http://127.0.0.1:8000/scripts/extensions/tts/edge-zh2.js',
        'http://127.0.0.1:8000/scripts/extensions/tts/openai-compatible-zh2.js',
    ]);
    assert.equal(urls.includes(entry), false);
    assert.equal(urls.some(href => href.endsWith('/index.js')), false);
});

test('TauriTavern provider URLs follow the live tauri script, not the tt-ext fetch', () => {
    const page = 'tauri://localhost/';
    const entry = entryUrlFromPage(page, 'index.js');
    assert.equal(entry, 'tauri://localhost/scripts/extensions/tts/index.js');
    assert.equal(ttsEntryFromScriptSrc(entry)?.href, entry);
    const thirdPartyModule = 'tt-ext://localhost/scripts/extensions/third-party/tts-prefetch/index.js';
    const guessedFromOwnModule = new URL('../../tts/index.js', thirdPartyModule).href;
    assert.equal(guessedFromOwnModule, 'tt-ext://localhost/scripts/extensions/tts/index.js');
    const urls = resolveProviderModuleUrls(entry, `import { EdgeTtsProvider } from './edge.js';`);
    assert.deepEqual(urls, ['tauri://localhost/scripts/extensions/tts/edge.js']);
    assert.equal(new URL(urls[0]).protocol, 'tauri:');
    assert.equal(ttsEntryFromScriptSrc(thirdPartyModule), null);
    assert.equal(formatPrefetchStatus({
        wrapped: 0,
        hookReason: 'edge-zh2.js: Cannot access EdgeTtsProvider before initialization',
        worker: false,
        workerReason: 'stack empty',
        last: '—',
    }), 'hooks: 0 wrapped (edge-zh2.js: Cannot access EdgeTtsProvider before initialization), worker: no (stack empty), last: —, hedge: 0, retry: 0\nhit 0, miss 0, pre 0, join 0, stream 0\nrecent: —');
});

test('an in-flight provider call leaves the wrapper open for the queue', async () => {
    const provider = {};
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    let bypassDuringCall = null;
    const original = function originalGenerate() {
        bypassDuringCall = providerGenerateBypassed(this);
        return gate.then(() => 'audio');
    };
    const pending = invokeProviderGenerate(provider, original, 'Beta', 'voice', 'Bot');
    assert.equal(bypassDuringCall, true);
    assert.equal(providerGenerateBypassed(provider), false);
    release();
    assert.equal(await pending, 'audio');
    assert.equal(providerGenerateBypassed(provider), false);
});
