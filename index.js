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
import { eventSource, event_types, saveSettingsDebounced, substituteParams } from '../../../../script.js';
import { extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import { power_user } from '../../../power-user.js';
import { armAudioQueue } from './lib/audio-guard.js';
import { captureBrowserTtsState } from './lib/capture.js';
import { clampConcurrency, createPrefetchController } from './lib/controller.js';
import { shouldKickPlayback } from './lib/playback-kick.js';
import { DEFAULT_VOICE_MARKER, expandTtsJob, voiceMapKeyFor } from './lib/text-prep.js';
import { providerImportSpecifiers, sourceSkipsIndentedCode } from './lib/tts-source.js';

const DISABLED_VOICE_MARKER = 'disabled';

const state = {
    skipIndentedCode: false,
};

const stashByProvider = new WeakMap();
let lastProvider = null;
let ttsAudio = null;
let endedHandler = null;

const controller = createPrefetchController({
    log: (...args) => log(...args),
});

function log(...args) {
    if (ensureSettings().debug) {
        console.info('[tts-prefetch]', ...args);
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

function cancel(reason) {
    if (lastProvider) {
        stashByProvider.delete(lastProvider);
    }
    controller.cancel();
    log('cancel', reason);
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
    setTimeout(() => {
        try {
            if (typeof endedHandler !== 'function') {
                return;
            }
            const captured = captureBrowserTtsState();
            const audio = ttsAudio || document.getElementById('tts_audio');
            if (!shouldKickPlayback({
                audio,
                queueLength: captured?.audioJobQueue?.length || 0,
                processorReady: Boolean(captured?.audioQueueProcessorReady),
                userPaused: Boolean(captured?.audioPaused),
            })) {
                return;
            }
            endedHandler.call(audio, new Event('ended'));
            log('kick playback');
        } catch (error) {
            log('playback kick failed', error);
        }
    }, 0);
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
    const ttsSettings = extension_settings.tts || {};

    return controller.onGenerate({
        provider,
        text,
        voiceId,
        voiceMapKey,
        concurrency: settings.concurrency,
        narrateByParagraphs: Boolean(ttsSettings.narrate_by_paragraphs),
        multiVoice: Boolean(ttsSettings.multi_voice_enabled),
        allowName2Display: Boolean(power_user?.allow_name2_display),
        charName: captured?.currentTtsJob?.name || '',
        stashText,
        queue: captured?.ttsJobQueue || null,
        currentJob: captured?.currentTtsJob || null,
        rvcEnabled: Boolean(extension_settings.rvc?.enabled && typeof globalThis.rvcVoiceConversion === 'function'),
        callOriginal: async (nextText, nextVoiceId, nextVoiceMapKey) => {
            provider.__ttsPrefetchDepth = (provider.__ttsPrefetchDepth || 0) + 1;
            try {
                return await original.call(provider, nextText, nextVoiceId, nextVoiceMapKey);
            } finally {
                provider.__ttsPrefetchDepth -= 1;
            }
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
            return provider.processText(value);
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
        if (this.__ttsPrefetchDepth) {
            return original.call(this, text, voiceId, voiceMapKey);
        }
        return handleGenerate(this, original, text, voiceId, voiceMapKey);
    }
    wrappedGenerateTts.__ttsPrefetchWrapped = true;
    Provider.prototype.generateTts = wrappedGenerateTts;
}

/**
 * @param {Function} Provider
 */
function wrapProcessText(Provider) {
    if (Provider.prototype.__ttsProcessHooked) {
        return;
    }
    const original = Provider.prototype.processText;
    function wrappedProcessText(text) {
        const result = typeof original === 'function' ? original.call(this, text) : text;
        return Promise.resolve(result).then(processed => {
            if (!this.__ttsPrefetchSkipStash) {
                stashByProvider.set(this, processed == null ? '' : String(processed));
            }
            return processed;
        });
    }
    wrappedProcessText.__ttsPrefetchWrapped = true;
    Provider.prototype.processText = wrappedProcessText;
    Provider.prototype.__ttsProcessHooked = true;
}

async function installProviderHooks() {
    const indexUrl = new URL('../../tts/index.js', import.meta.url);
    let source = '';
    try {
        const response = await fetch(indexUrl);
        if (response.ok) {
            source = await response.text();
        }
    } catch (error) {
        log('failed to read built-in TTS source', error);
    }
    state.skipIndentedCode = sourceSkipsIndentedCode(source);
    const specs = new Set(providerImportSpecifiers(source));
    for (const spec of specs) {
        try {
            const loaded = await import(new URL(spec, indexUrl.href));
            for (const value of Object.values(loaded)) {
                if (typeof value === 'function' && typeof value.prototype?.generateTts === 'function') {
                    wrapProviderClass(value);
                }
            }
        } catch (error) {
            log('provider import failed', spec, error);
        }
    }
    log('hooks installed', { providers: specs.size, skipIndentedCode: state.skipIndentedCode });
}

function bindSettings(root) {
    const settings = ensureSettings();
    const enabled = root.querySelector('#tts_prefetch_enabled');
    const concurrency = root.querySelector('#tts_prefetch_concurrency');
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
    document.querySelector('#tts_provider')?.addEventListener('change', () => cancel('provider'));
}

export async function init() {
    ensureSettings();
    installAudioCapture();
    watchCancellation();
    await installProviderHooks();
    await mountSettings();
}

// SillyTavern only loads index.js as a module; it never calls exported hooks.
jQuery(async () => {
    try {
        await init();
    } catch (error) {
        console.error('[tts-prefetch] init failed', error);
    }
});
