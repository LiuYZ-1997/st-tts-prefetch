/**
 * SillyTavern / TauriTavern third-party extension.
 *
 * The built-in TTS module keeps `ttsJobQueue` private and synthesizes one paragraph
 * at a time. The next request starts only on a worker turn, and that turn often
 * does not play audio that arrives after it has already looked at the queue, so
 * short paragraphs leave a gap. With paragraph narration off, the whole message
 * is one request and nothing plays until it finishes.
 *
 * This extension wraps each provider class's `generateTts` (discovered from the
 * built-in `index.js` imports, so MiniMax, Volcengine, OpenAI, and the rest stay
 * untouched) and reads the live queue through `debugTtsPlayback`. The original
 * queue still plays audio in order. We only start the provider early and reuse
 * those bytes when the queue asks for the same paragraph.
 */
import { chat, eventSource, event_types, isStreamingEnabled, saveSettingsDebounced, streamingProcessor, substituteParams } from '../../../../script.js';
import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { power_user } from '../../../power-user.js';
import { invokeProviderGenerate, providerGenerateBypassed } from './lib/audio-cache.js';
import { armAudioQueue } from './lib/audio-guard.js';
import { captureBrowserTtsState } from './lib/capture.js';
import { clampConcurrency, createPrefetchController } from './lib/controller.js';
import { clampHedgeSeconds } from './lib/hedge.js';
import { installOnEndedSetter, isTtsWorkerInterval, playbackKickAction, workerMissReason } from './lib/playback-kick.js';
import { installProviderBindCapture, looksLikeTtsProvider } from './lib/provider-bind.js';
import { streamingPieces, streamPrefetchAllowed } from './lib/stream-prefetch.js';
import { DEFAULT_VOICE_MARKER, expandTtsJob, voiceMapKeyFor } from './lib/text-prep.js';
import { classifyHiddenJob, stripOrphanHiddenTags } from './lib/hidden-blocks.js';
import {
    entryUrlFromPage,
    formatPrefetchStatus,
    manifestEntryFile,
    noteQueueWait,
    resolveProviderModuleUrls,
    sourceSkipsIndentedCode,
    ttsEntryFromScriptSrc,
} from './lib/tts-source.js';

const DISABLED_VOICE_MARKER = 'disabled';

const state = {
    skipIndentedCode: false,
    wrappedProviders: 0,
};

const statusState = {
    worker: false,
    workerReason: '',
    hookReason: 'waiting for tts',
    last: '—',
    hedges: 0,
    retries: 0,
    hits: 0,
    misses: 0,
    prefetches: 0,
    streamed: 0,
    joins: 0,
    joinWaits: [],
    recent: [],
};

const stashByProvider = new WeakMap();
let lastProvider = null;
let ttsAudio = null;
let endedHandler = null;
let workerTick = null;
/** @type {string} Live TTS entry filename (`index.js`, `index-zh2.js`, …). */
let entryFile = '';

installTtsWorkerCapture();
try {
    installProviderBindCapture(provider => rememberProvider(provider));
} catch (error) {
    console.error('[tts-prefetch] provider capture failed', error);
}
void learnEntryFile();

const controller = createPrefetchController({
    log: (...args) => {
        rememberStatus(args);
        log(...args);
    },
});

function log(...args) {
    if (ensureSettings().debug) {
        console.info('[tts-prefetch]', ...args);
    }
}

function rememberStatus(args) {
    const kind = args[0];
    if (kind === 'synthesize') {
        statusState.last = 'miss';
    } else if (kind === 'cache hit') {
        statusState.last = 'hit';
    } else if (kind === 'prefetch') {
        statusState.last = 'prefetch';
        statusState.prefetches += 1;
    } else if (kind === 'stream') {
        statusState.streamed += 1;
    } else if (kind === 'no queue') {
        statusState.last = 'no queue';
    } else if (kind === 'hedge') {
        statusState.hedges += 1;
    } else if (kind === 'retry') {
        statusState.retries += 1;
    } else if (kind === 'queue-wait') {
        noteQueueWait(statusState, args[1], args[2]);
    }
    renderStatus();
}

function renderStatus() {
    const el = document.getElementById('tts_prefetch_status');
    if (!el) {
        return;
    }
    el.textContent = formatPrefetchStatus({
        wrapped: state.wrappedProviders,
        hookReason: statusState.hookReason,
        worker: statusState.worker,
        workerReason: statusState.workerReason,
        last: statusState.last,
        hedges: statusState.hedges,
        retries: statusState.retries,
        hits: statusState.hits,
        misses: statusState.misses,
        prefetches: statusState.prefetches,
        streamed: statusState.streamed,
        joins: statusState.joins,
        joinWaits: statusState.joinWaits,
        recent: statusState.recent,
    });
}

function shortError(error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return message.replace(/\s+/g, ' ').trim();
}

/**
 * TTS starts its 1-second worker inside `init()`, which runs after this
 * module when our loading_order is lower. Keep the bound callback so a
 * paragraph can be played without waiting for that timer.
 */
function installTtsWorkerCapture() {
    const original = globalThis.setInterval;
    if (typeof original !== 'function' || globalThis.__ttsPrefetchInterval) {
        return;
    }
    globalThis.setInterval = function patchedSetInterval(fn, delay, ...args) {
        const id = original.call(this, fn, delay, ...args);
        try {
            const stack = new Error().stack || '';
            let callbackSource = '';
            try {
                callbackSource = typeof fn === 'function' ? Function.prototype.toString.call(fn) : '';
            } catch {
                callbackSource = '';
            }
            const hint = {
                callbackName: typeof fn === 'function' ? fn.name : '',
                callbackSource,
                ttsInitializing: ttsInitWindowOpen(),
            };
            // The last 1000ms match while TTS init is open is the worker. An
            // earlier timer from another extension is replaced by that one.
            if (typeof fn === 'function' && isTtsWorkerInterval(delay, stack, entryFile, hint) && (!workerTick || hint.ttsInitializing)) {
                workerTick = () => fn(...args);
                statusState.worker = true;
                statusState.workerReason = '';
                renderStatus();
            } else if (!workerTick && Number(delay) === 1000) {
                const reason = workerMissReason(stack);
                const mentionsTts = stack.includes('/tts/') || (entryFile && stack.includes(entryFile));
                if (!statusState.workerReason || mentionsTts) {
                    statusState.workerReason = reason;
                    renderStatus();
                }
            }
        } catch {
            // Identifying the timer is optional. Playback still uses the ended handler.
        }
        return id;
    };
    globalThis.__ttsPrefetchInterval = true;
}

function ttsInitWindowOpen() {
    try {
        if (typeof document === 'undefined' || !document.getElementById) {
            return false;
        }
        const settingsReady = Boolean(document.getElementById('tts_enabled') || document.getElementById('tts_container'));
        const audioMounted = Boolean(document.getElementById('tts_audio'));
        return settingsReady && !audioMounted;
    } catch {
        return false;
    }
}

function ensureSettings() {
    if (!extension_settings.tts_prefetch || typeof extension_settings.tts_prefetch !== 'object') {
        extension_settings.tts_prefetch = { enabled: true, concurrency: 2, debug: false };
    }
    const settings = extension_settings.tts_prefetch;
    if (typeof settings.enabled !== 'boolean') {
        settings.enabled = true;
    }
    settings.concurrency = clampConcurrency(settings.concurrency ?? 2);
    settings.hedgeSeconds = clampHedgeSeconds(settings.hedgeSeconds ?? 12);
    settings.debug = Boolean(settings.debug);
    return settings;
}

function extensionNameFromUrl() {
    const parts = new URL(import.meta.url).pathname.split('/').filter(Boolean);
    const marker = parts.lastIndexOf('third-party');
    if (marker >= 0 && parts[marker + 1]) {
        return `third-party/${decodeURIComponent(parts[marker + 1])}`;
    }
    return 'third-party/tts-prefetch';
}

function isSystemProvider(provider) {
    if (extension_settings.tts?.currentProvider === 'System') {
        return true;
    }
    return provider?.constructor?.name === 'SystemTtsProvider';
}

function calledFromPreview() {
    const stack = new Error().stack || '';
    return stack.includes('previewTtsVoice') || stack.includes('tts_preview');
}

let streamSerial = 0;
let lastStreamMes = '';
let lastStreamEnded = false;

function cancel(reason) {
    streamSerial += 1;
    lastStreamMes = '';
    lastStreamEnded = false;
    if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = 0;
    }
    streamWantEnded = false;
    streamForce = false;
    if (lastProvider) {
        stashByProvider.delete(lastProvider);
    }
    controller.cancel();
    log('cancel', reason);
}

function rememberProvider(provider) {
    if (looksLikeTtsProvider(provider)) {
        lastProvider = provider;
    }
}

function takeSnapshot() {
    try {
        const captured = captureBrowserTtsState();
        if (captured?.audioJobQueue) {
            armAudioQueue(captured.audioJobQueue, () => controller.epoch, schedulePlaybackKick);
        }
        return captured;
    } catch (error) {
        log('snapshot failed', error);
        return null;
    }
}

function installAudioCapture() {
    const proto = globalThis.HTMLMediaElement?.prototype;
    if (!proto || proto.__ttsPrefetchCapture) {
        return;
    }
    try {
        installAudioCaptureOn(proto);
    } catch (error) {
        log('audio capture failed', error);
    }
}

function installAudioCaptureOn(proto) {
    const originalAdd = proto.addEventListener;
    proto.addEventListener = function patchedAddEventListener(type, listener, options) {
        if (this?.id === 'tts_audio') {
            ttsAudio = this;
            if (type === 'ended' && typeof listener === 'function') {
                endedHandler = listener;
            }
        }
        return originalAdd.call(this, type, listener, options);
    };
    installOnEndedSetter(proto, (element, listener) => {
        if (element?.id !== 'tts_audio') {
            return;
        }
        ttsAudio = element;
        // The property handler on TauriTavern closes over one job. Calling it
        // again from the kick completes that job. The worker only looks at the
        // queue. The browser still invokes `listener` through the original setter.
        endedHandler = function kickFromOnEnded(event) {
            if (typeof workerTick === 'function') {
                workerTick();
                return;
            }
            if (element.ended) {
                listener.call(element, event);
            }
        };
    });
    const originalPlay = proto.play;
    if (typeof originalPlay === 'function') {
        proto.play = function patchedPlay(...args) {
            if (this?.id === 'tts_audio') {
                ttsAudio = this;
            }
            return originalPlay.apply(this, args);
        };
    }
    Object.defineProperty(proto, '__ttsPrefetchCapture', { value: true });
}

/**
 * Ask the built-in worker to look at the audio queue again. The timeout lands
 * after the current worker turn releases its mutex, so a paragraph that was
 * pushed at the end of that turn starts playing instead of waiting for the
 * one-second poll.
 */
function schedulePlaybackKick() {
    setTimeout(runPlaybackKick, 0);
}

function runPlaybackKick() {
    try {
        const captured = captureBrowserTtsState();
        const audio = ttsAudio || document.getElementById('tts_audio');
        const action = playbackKickAction({
            audio,
            queueLength: captured?.audioJobQueue?.length || 0,
            processorReady: Boolean(captured?.audioQueueProcessorReady),
            userPaused: Boolean(captured?.audioPaused),
            hasEndedHandler: typeof endedHandler === 'function',
            hasWorker: typeof workerTick === 'function',
        });
        if (action === 'ended') {
            endedHandler.call(audio, new Event('ended'));
        } else if (action === 'worker') {
            workerTick();
        } else {
            return;
        }
        log('kick playback', action);
    } catch (error) {
        log('playback kick failed', error);
    }
}

/**
 * @param {object} provider
 * @param {Function} original
 * @param {string} text
 * @param {string} voiceId
 * @param {string} [voiceMapKey]
 */
async function handleGenerate(provider, original, text, voiceId, voiceMapKey) {
    lastProvider = provider;
    const settings = ensureSettings();
    if (!settings.enabled || isSystemProvider(provider) || calledFromPreview()) {
        if (!calledFromPreview()) {
            stashByProvider.delete(provider);
        }
        return original.call(provider, text, voiceId, voiceMapKey);
    }

    const stashText = stashByProvider.has(provider) ? stashByProvider.get(provider) : undefined;
    stashByProvider.delete(provider);
    const captured = takeSnapshot();
    if (!captured?.ttsJobQueue) {
        rememberStatus('no queue');
    }
    const ttsSettings = extension_settings.tts || {};

    return controller.onGenerate({
        provider,
        text,
        voiceId,
        voiceMapKey,
        concurrency: settings.concurrency,
        hedgeMs: settings.hedgeSeconds * 1000,
        narrateByParagraphs: Boolean(ttsSettings.narrate_by_paragraphs),
        multiVoice: Boolean(ttsSettings.multi_voice_enabled),
        allowName2Display: Boolean(power_user?.allow_name2_display),
        charName: captured?.currentTtsJob?.name || '',
        stashText,
        queue: captured?.ttsJobQueue || null,
        currentJob: captured?.currentTtsJob || null,
        rvcEnabled: Boolean(extension_settings.rvc?.enabled && typeof globalThis.rvcVoiceConversion === 'function'),
        translatedOnly: Boolean(ttsSettings.narrate_translated_only),
        callOriginal: (nextText, nextVoiceId, nextVoiceMapKey) => {
            return invokeProviderGenerate(provider, original, nextText, nextVoiceId, nextVoiceMapKey);
        },
        expandJob: job => expandJob(provider, job),
        resolveVoice: piece => resolveVoice(provider, captured?.voiceMap || {}, piece),
    });
}

/**
 * @param {object} provider
 * @param {object} job
 */
function expandJob(provider, job) {
    provider.__ttsPrefetchSkipStash = (provider.__ttsPrefetchSkipStash || 0) + 1;
    const ttsSettings = extension_settings.tts || {};
    return expandTtsJob(job, ttsSettings, {
        substituteParams,
        skipIndentedCode: state.skipIndentedCode,
        separator: provider.separator || ' ... ',
        allowName2Display: Boolean(power_user?.allow_name2_display),
        processText: async (value) => {
            if (typeof provider.processText !== 'function') {
                return value;
            }
            const raw = ttsSettings.narrate_translated_only
                ? (job?.extra?.display_text || job?.mes)
                : job?.mes;
            provider.__ttsPrefetchRawOverride = { raw: raw == null ? null : String(raw), id: job?.id ?? null };
            try {
                return provider.processText(value);
            } finally {
                provider.__ttsPrefetchRawOverride = null;
            }
        },
    }).finally(() => {
        provider.__ttsPrefetchSkipStash -= 1;
    });
}

/**
 * @param {object} provider
 * @param {object} voiceMap
 * @param {{name?: string, segmentType?: string}} piece
 */
async function resolveVoice(provider, voiceMap, piece) {
    if (typeof provider?.getVoice !== 'function') {
        return null;
    }
    const multiVoice = Boolean(extension_settings.tts?.multi_voice_enabled);
    const name = piece?.name || '';
    const voiceMapKey = voiceMapKeyFor(name, piece?.segmentType || 'other', multiVoice);
    let entry = voiceMap?.[voiceMapKey];
    if (entry === DEFAULT_VOICE_MARKER) {
        entry = voiceMap?.[DEFAULT_VOICE_MARKER];
    }
    if (!entry || entry === DISABLED_VOICE_MARKER) {
        return null;
    }
    try {
        const voice = await provider.getVoice(entry);
        if (!voice || voice.voice_id == null || voice.voice_id === '') {
            return null;
        }
        return { voiceId: voice.voice_id, voiceMapKey };
    } catch (error) {
        log('voice lookup failed', error);
        return null;
    }
}

/**
 * @param {Function} Provider
 */
function wrapProviderClass(Provider) {
    if (typeof Provider !== 'function' || !Provider.prototype) {
        return;
    }
    wrapProcessText(Provider);
    const original = Provider.prototype.generateTts;
    if (typeof original !== 'function' || original.__ttsPrefetchWrapped) {
        return;
    }
    async function wrappedGenerateTts(text, voiceId, voiceMapKey) {
        rememberProvider(this);
        // Set only while the unwrapped method is still on the stack. An official
        // queue call that arrives during the network wait must reach the cache.
        if (providerGenerateBypassed(this)) {
            return original.call(this, text, voiceId, voiceMapKey);
        }
        return handleGenerate(this, original, text, voiceId, voiceMapKey);
    }
    wrappedGenerateTts.__ttsPrefetchWrapped = true;
    wrappedGenerateTts.__ttsPrefetchOriginal = original;
    Provider.prototype.generateTts = wrappedGenerateTts;
    state.wrappedProviders += 1;
    renderStatus();
}

/**
 * @param {Function} Provider
 */

/**
 * The queue filters a job before `processText`, so the text it receives has
 * already lost the tags that identify a hidden block. Remember the raw
 * argument of `generateTts` is not enough either: segmented jobs carry the
 * processed text. The raw `mes` is read from the live job instead.
 */
function liveJobRawText() {
    try {
        const captured = captureBrowserTtsState();
        const job = captured?.currentTtsJob;
        if (!job) {
            return null;
        }
        const raw = extension_settings.tts?.narrate_translated_only
            ? (job.extra?.display_text || job.mes)
            : job.mes;
        return raw == null ? null : String(raw);
    } catch {
        return null;
    }
}

function chatMessageTexts(preferId) {
    if (!Array.isArray(chat)) {
        return [];
    }
    const texts = [];
    if (Number.isInteger(preferId) && chat[preferId]?.mes) {
        texts.push(String(chat[preferId].mes));
    }
    for (let i = chat.length - 1; i >= 0 && texts.length < 12; i--) {
        const mes = chat[i]?.mes;
        if (mes && !texts.includes(String(mes))) {
            texts.push(String(mes));
        }
    }
    return texts;
}

/**
 * Drop hidden lines before the queue turns them into audio. Returning ''
 * makes the built-in queue finish the job without calling `generateTts`.
 */
function filterHiddenForPlayback(provider, processed, override = null) {
    try {
        const tts = extension_settings.tts || {};
        const captured = (() => {
            try {
                return captureBrowserTtsState();
            } catch {
                return null;
            }
        })();
        const job = captured?.currentTtsJob || null;
        // Prefetch expands queued jobs that are not the live one: classify
        // them by their own raw text, not by the job that is playing.
        const raw = override ? override.raw : liveJobRawText();
        const messages = chatMessageTexts(override ? override.id : job?.id);
        const candidates = [];
        if (raw != null) {
            candidates.push(raw);
        }
        candidates.push(processed);
        for (const candidate of candidates) {
            const verdict = classifyHiddenJob(candidate, messages, tts);
            if (verdict.hidden) {
                statusState.hiddenSkipped = (statusState.hiddenSkipped || 0) + 1;
                log('skip hidden', verdict.reason, candidate.slice(0, 60));
                return '';
            }
        }
        let stripped = stripOrphanHiddenTags(processed, messages, tts);
        if (stripped.includes('\n')) {
            // Several lines left (whole-message job): drop the hidden ones.
            const kept = stripped.split('\n').filter(line => !classifyHiddenJob(line, messages, tts).hidden);
            stripped = kept.join('\n');
        }
        if (!stripped && String(processed).trim()) {
            statusState.hiddenSkipped = (statusState.hiddenSkipped || 0) + 1;
            return '';
        }
        if (!stripped && String(processed).trim() && !/[\p{L}\p{N}]/u.test(processed)) {
            return '';
        }
        return stripped;
    } catch (error) {
        log('hidden filter failed', error);
        return processed;
    }
}

function wrapProcessText(Provider) {
    if (Provider.prototype.__ttsProcessHooked) {
        return;
    }
    const original = Provider.prototype.processText;
    function wrappedProcessText(text) {
        // Read synchronously: expandJob sets it only around this call.
        const override = this.__ttsPrefetchRawOverride || null;
        const result = typeof original === 'function' ? original.call(this, text) : text;
        return Promise.resolve(result).then(processed => {
            let value = processed == null ? '' : String(processed);
            if (ensureSettings().enabled) {
                value = filterHiddenForPlayback(this, value, override);
            }
            if (!this.__ttsPrefetchSkipStash) {
                stashByProvider.set(this, value);
            }
            return value;
        });
    }
    wrappedProcessText.__ttsPrefetchWrapped = true;
    Provider.prototype.processText = wrappedProcessText;
    Provider.prototype.__ttsProcessHooked = true;
}

async function waitForBuiltinTts() {
    const started = Date.now();
    while (!document.getElementById('tts_audio')) {
        if (Date.now() - started > 10000) {
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    return true;
}

/**
 * The manifest names the real entry (`index.js` or `index-zh2.js`) before that
 * file calls setInterval. Fetching it does not evaluate the module.
 */
async function learnEntryFile() {
    try {
        const response = await fetch('/scripts/extensions/tts/manifest.json', { cache: 'no-store' });
        if (!response.ok) {
            return;
        }
        const file = manifestEntryFile(await response.json());
        if (file) {
            entryFile = file;
        }
    } catch {
        // The script tag is the fallback once TTS has loaded.
    }
}

function findTtsEntryScript() {
    const nodes = [];
    const byId = document.getElementById('tts-js');
    if (byId) {
        nodes.push(byId);
    }
    nodes.push(...document.scripts);
    for (const node of nodes) {
        const found = ttsEntryFromScriptSrc(node?.src || '');
        if (found) {
            return found;
        }
    }
    return null;
}

/**
 * Live entry URL. Prefer the script tag the page actually loaded (its `.src`
 * is absolute, so a `tauri://localhost` page stays on that origin). Fall back
 * to manifest.json `js` resolved against this page, never against this
 * extension's import.meta.url and never against `tt-ext://`.
 */
async function discoverTtsEntry() {
    const fromDom = findTtsEntryScript();
    if (fromDom) {
        return fromDom;
    }
    const response = await fetch('/scripts/extensions/tts/manifest.json', { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`manifest HTTP ${response.status}`);
    }
    const file = manifestEntryFile(await response.json());
    if (!file) {
        throw new Error('manifest js missing');
    }
    return { href: entryUrlFromPage(globalThis.location?.href || 'http://localhost/', file), file };
}

async function installProviderHooks() {
    // The audio element is appended at the end of TTS init, so the live entry
    // has finished evaluating. Importing a provider before that re-runs the entry.
    const ready = await waitForBuiltinTts();
    if (!ready) {
        statusState.hookReason = 'tts audio element missing';
    }
    let entry;
    try {
        entry = await discoverTtsEntry();
    } catch (error) {
        statusState.hookReason = `no tts entry (${shortError(error)})`;
        renderStatus();
        return;
    }
    entryFile = entry.file;
    let source = '';
    try {
        const response = await fetch(entry.href, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        source = await response.text();
    } catch (error) {
        statusState.hookReason = `read ${entry.file} failed: ${shortError(error)}`;
        renderStatus();
        log('failed to read built-in TTS source', entry.href, error);
        return;
    }
    // Text only. Importing this URL would evaluate a second copy of the entry.
    state.skipIndentedCode = sourceSkipsIndentedCode(source);
    const urls = resolveProviderModuleUrls(entry.href, source);
    if (!urls.length) {
        statusState.hookReason = `${entry.file} has no provider imports`;
        renderStatus();
        return;
    }
    /** @type {string[]} */
    const failures = [];
    for (const href of urls) {
        try {
            const loaded = await import(href);
            let found = false;
            for (const value of Object.values(loaded)) {
                if (typeof value === 'function' && typeof value.prototype?.generateTts === 'function') {
                    wrapProviderClass(value);
                    found = true;
                }
            }
            if (!found) {
                failures.push(`${href.split('/').pop()}: no generateTts export`);
            }
        } catch (error) {
            failures.push(`${href.split('/').pop()}: ${shortError(error)}`);
            log('provider import failed', href, error);
        }
    }
    if (state.wrappedProviders === 0) {
        const extra = failures.length > 1 ? ` (+${failures.length - 1})` : '';
        statusState.hookReason = `${failures[0] || 'no generateTts export'}${extra}`;
    } else {
        statusState.hookReason = '';
    }
    renderStatus();
    log('hooks installed', {
        entry: entry.file,
        providers: urls.length,
        wrapped: state.wrappedProviders,
        skipIndentedCode: state.skipIndentedCode,
    });
}

function bindSettings(root) {
    const settings = ensureSettings();
    const enabled = root.querySelector('#tts_prefetch_enabled');
    const concurrency = root.querySelector('#tts_prefetch_concurrency');
    const hedge = root.querySelector('#tts_prefetch_hedge');
    const debug = root.querySelector('#tts_prefetch_debug');
    if (enabled) {
        enabled.checked = settings.enabled;
        enabled.addEventListener('change', () => {
            ensureSettings().enabled = enabled.checked;
            if (!enabled.checked) {
                cancel('disabled');
            }
            saveSettingsDebounced();
        });
    }
    if (concurrency) {
        concurrency.value = String(settings.concurrency);
        concurrency.addEventListener('change', () => {
            const next = clampConcurrency(concurrency.value);
            concurrency.value = String(next);
            ensureSettings().concurrency = next;
            saveSettingsDebounced();
        });
    }
    if (hedge) {
        hedge.value = String(settings.hedgeSeconds);
        hedge.addEventListener('change', () => {
            const next = clampHedgeSeconds(hedge.value);
            hedge.value = String(next);
            ensureSettings().hedgeSeconds = next;
            saveSettingsDebounced();
        });
    }
    if (debug) {
        debug.checked = settings.debug;
        debug.addEventListener('change', () => {
            ensureSettings().debug = debug.checked;
            saveSettingsDebounced();
        });
    }
}

async function loadSettingsHtml() {
    try {
        const html = await renderExtensionTemplateAsync(extensionNameFromUrl(), 'settings');
        if (html?.includes('tts_prefetch_settings')) {
            return html;
        }
    } catch (error) {
        log('settings template failed', error);
    }
    const response = await fetch(new URL('./settings.html', import.meta.url));
    if (!response.ok) {
        throw new Error(`settings.html HTTP ${response.status}`);
    }
    return response.text();
}

async function mountSettings() {
    const parent = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!parent) {
        return;
    }
    let root = null;
    try {
        const html = await loadSettingsHtml();
        const holder = document.createElement('div');
        holder.innerHTML = html;
        root = holder.querySelector('#tts_prefetch_settings') || holder.firstElementChild;
    } catch (error) {
        log('settings template failed', error);
    }
    if (!root) {
        return;
    }
    parent.append(root);
    bindSettings(root);
    renderStatus();
}

function on(type, handler) {
    if (type) {
        eventSource.on(type, handler);
    }
}

function playbackLooksBusy(captured) {
    return Boolean(captured && (
        captured.ttsJobQueue.length > 0
        || captured.audioJobQueue.length > 0
        || captured.currentTtsJob
        || captured.currentAudioJob
    ));
}

function watchCancellation() {
    on(event_types.MESSAGE_SWIPED, () => cancel('swipe'));
    on(event_types.CHAT_CHANGED, () => cancel('chat'));
    on(event_types.GROUP_UPDATED, () => cancel('group'));
    // Deleting an older message does not stop playback. The built-in resets
    // only when the spoken message itself is gone, and that reset runs before
    // this listener because TTS initializes first.
    on(event_types.MESSAGE_DELETED, () => {
        const captured = captureBrowserTtsState();
        if (captured && !playbackLooksBusy(captured)) {
            cancel('delete');
        }
    });
    document.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element) || !target.closest('#ttsExtensionMenuItem')) {
            return;
        }
        // The same button starts playback when idle. Cancelling then would
        // throw away audio that can be replayed for free.
        const captured = captureBrowserTtsState();
        if (!captured || playbackLooksBusy(captured)) {
            cancel('stop');
        }
    }, true);
    const providerSelect = document.querySelector('#tts_provider');
    // Run before the built-in handler constructs the next provider, so a bind
    // during that construction replaces the instance we just cleared.
    providerSelect?.addEventListener('change', () => {
        lastProvider = null;
    }, true);
    providerSelect?.addEventListener('change', () => cancel('provider'));
}

/**
 * The built-in queue asks for audio when the reply is finished. Start the
 * paragraphs that already end in a newline while tokens are still arriving,
 * and the last paragraph when generation ends, before that queue request.
 * The listener must not return a promise: STREAM_TOKEN_RECEIVED is awaited
 * by the stream loop.
 */
function watchStreaming() {
    on(event_types.STREAM_TOKEN_RECEIVED, () => {
        scheduleStreamPrefetch(false, false);
    });
    on(event_types.GENERATION_ENDED, () => {
        scheduleStreamPrefetch(true, false);
    });
    on(event_types.GENERATION_STOPPED, () => {
        cancel('generation stop');
    });
    const root = document.getElementById('chat');
    if (root && typeof MutationObserver === 'function' && !root.__ttsPrefetchStream) {
        const observer = new MutationObserver(() => scheduleStreamPrefetch(false, false));
        observer.observe(root, { subtree: true, childList: true, characterData: true });
        root.__ttsPrefetchStream = true;
    }
}

let streamTimer = 0;
let streamWantEnded = false;
let streamForce = false;

function scheduleStreamPrefetch(generationEnded, force) {
    if (generationEnded) {
        streamWantEnded = true;
    }
    if (force) {
        streamForce = true;
    }
    if (streamTimer) {
        if (!generationEnded) {
            return;
        }
        clearTimeout(streamTimer);
        streamTimer = 0;
    }
    const serial = streamSerial;
    streamTimer = setTimeout(() => {
        streamTimer = 0;
        const ended = streamWantEnded;
        const forced = streamForce;
        streamWantEnded = false;
        streamForce = false;
        void runStreamPrefetch(serial, ended, forced);
    }, streamWantEnded ? 0 : 50);
}

async function runStreamPrefetch(serial, generationEnded, force) {
    try {
        if (serial !== streamSerial) {
            return;
        }
        const settings = ensureSettings();
        const tts = extension_settings.tts || {};
        const processor = streamingProcessor;
        const message = Array.isArray(chat) && chat.length ? chat[chat.length - 1] : null;
        const provider = lastProvider;
        if (!streamPrefetchAllowed(message, {
            enabled: settings.enabled,
            ttsEnabled: Boolean(tts.enabled),
            autoGeneration: Boolean(tts.auto_generation),
            periodicStreaming: Boolean(tts.periodic_auto_generation && isStreamingEnabled()),
            systemProvider: !provider || isSystemProvider(provider),
            stopped: Boolean(processor?.isStopped),
            quietOrImpersonate: Boolean(processor && ['quiet', 'impersonate'].includes(processor.type)),
            generationActive: Boolean(processor && !processor.isFinished && !processor.isStopped),
            generationEnded,
        })) {
            return;
        }
        if (!force && message.mes === lastStreamMes && generationEnded === lastStreamEnded) {
            return;
        }
        const original = provider.generateTts?.__ttsPrefetchOriginal;
        if (typeof original !== 'function') {
            return;
        }
        const pieces = await streamingPieces(message.mes, {
            ...tts,
            rvcEnabled: Boolean(extension_settings.rvc?.enabled && typeof globalThis.rvcVoiceConversion === 'function'),
        }, {
            charName: message.name || '',
            extra: message.extra,
            substituteParams,
            skipIndentedCode: state.skipIndentedCode,
            separator: provider.separator || ' ... ',
            allowName2Display: Boolean(power_user?.allow_name2_display),
            processText: value => processTextForStream(provider, value),
        }, { generationEnded });
        if (serial !== streamSerial || provider !== lastProvider) {
            return;
        }
        const captured = captureBrowserTtsState();
        await controller.prefetchPieces({
            provider,
            pieces,
            concurrency: settings.concurrency,
            hedgeMs: settings.hedgeSeconds * 1000,
            callOriginal: (text, voiceId, voiceMapKey) => {
                return invokeProviderGenerate(provider, original, text, voiceId, voiceMapKey);
            },
            resolveVoice: piece => resolveVoice(provider, captured?.voiceMap || {}, piece),
            onSlotFree: () => {
                if (serial === streamSerial) {
                    scheduleStreamPrefetch(generationEnded, true);
                }
            },
        });
        if (serial === streamSerial) {
            lastStreamMes = message.mes;
            lastStreamEnded = generationEnded;
        }
    } catch (error) {
        log('stream prefetch failed', error);
    }
}

function processTextForStream(provider, value) {
    provider.__ttsPrefetchSkipStash = (provider.__ttsPrefetchSkipStash || 0) + 1;
    provider.__ttsPrefetchRawOverride = { raw: null, id: null };
    let run;
    try {
        run = typeof provider.processText === 'function' ? provider.processText(value) : value;
    } finally {
        provider.__ttsPrefetchRawOverride = null;
    }
    return Promise.resolve(run).finally(() => {
        provider.__ttsPrefetchSkipStash -= 1;
    });
}

export async function init() {
    ensureSettings();
    installAudioCapture();
    watchCancellation();
    watchStreaming();
    await installProviderHooks();
    await mountSettings();
    renderStatus();
}

jQuery(async () => {
    try {
        await init();
    } catch (error) {
        statusState.hookReason = `init failed: ${shortError(error)}`;
        renderStatus();
        console.error('[tts-prefetch] init failed', error);
    }
});
