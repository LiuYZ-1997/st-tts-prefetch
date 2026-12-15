/**
 * Paragraphs to synthesize while a reply is still streaming.
 *
 * The built-in queue does not ask for audio until the reply is finished
 * (auto playback listens for CHARACTER_MESSAGE_RENDERED). A paragraph is sent
 * here only once a later newline has arrived, or generation has ended. The
 * strings are the ones `generateTts` will be called with: paragraph mode splits
 * on `\n` and filters each line, whole-message mode filters once and then
 * splits only the way the prefetch controller does. Anything else misses the
 * cache and bills the provider twice.
 */

import {
    expandTtsJob,
    finalizeTtsText,
    parseMessageSegments,
    planWholeMessageSplit,
    prepareFilteredText,
    splitNonEmptyLines,
} from './text-prep.js';

/**
 * Text up to and including the last newline. The line still being written is
 * excluded. No newline means nothing is final yet.
 * @param {string} text
 * @returns {string}
 */
export function completeMessagePrefix(text) {
    const value = String(text ?? '');
    const index = value.lastIndexOf('\n');
    if (index < 0) {
        return '';
    }
    return value.slice(0, index + 1);
}

/**
 * Drop an unclosed fence or tag from a whole-message prefix.
 * Paragraph mode must not use this: the queue filters each line on its own and
 * will speak a tag line. Whole-message mode removes a block once it closes, so
 * synthesizing the inside early would bill text the queue never requests.
 * @param {string} text
 * @param {object} [settings]
 * @returns {string}
 */
export function holdBackUnclosed(text, settings = {}) {
    let out = String(text ?? '');
    if (settings.skip_codeblocks) {
        out = cutUnclosedMarker(out, '```');
        out = cutUnclosedMarker(out, '~~~');
    }
    if (settings.skip_tags) {
        out = cutUnclosedTag(out);
    }
    return out;
}

/**
 * Whether this message should be sent to the provider while it streams.
 * User and system messages are never sent. Periodic auto playback asks for a
 * diff, not these paragraphs, so it is left to the built-in queue.
 * @param {object} message
 * @param {object} [flags]
 * @returns {boolean}
 */
export function streamPrefetchAllowed(message, flags = {}) {
    if (!flags.enabled || !flags.ttsEnabled || !flags.autoGeneration) {
        return false;
    }
    if (flags.periodicStreaming || flags.systemProvider || flags.stopped) {
        return false;
    }
    if (flags.quietOrImpersonate) {
        return false;
    }
    if (!flags.generationEnded && !flags.generationActive) {
        return false;
    }
    if (!message || message.is_user || message.is_system) {
        return false;
    }
    const mes = message.mes;
    if (mes == null || mes === '' || mes === '...') {
        return false;
    }
    return true;
}

/**
 * `generateTts` texts for a message that is already final.
 * @param {string} mes
 * @param {object} [settings]
 * @param {object} [deps]
 * @returns {Promise<{text: string, name: string, segmentType: string}[]>}
 */
export async function spokenPieces(mes, settings = {}, deps = {}) {
    const name = deps.charName || '';
    if (settings.narrate_by_paragraphs) {
        const pieces = [];
        for (const line of splitNonEmptyLines(mes)) {
            const expanded = await expandTtsJob({
                mes: line,
                name,
                extra: deps.extra,
            }, settings, deps);
            pieces.push(...expanded);
        }
        return pieces;
    }

    const raw = settings.narrate_translated_only ? (deps.extra?.display_text || mes || '') : (mes ?? '');
    if (settings.rvcEnabled) {
        return expandTtsJob({ mes: raw, name, extra: deps.extra }, settings, deps);
    }

    const stash = await filteredStash(raw, settings, deps);
    const spoken = finalizeTtsText(stash, name, { allowName2Display: Boolean(deps.allowName2Display) });
    if (!String(spoken).trim()) {
        return [];
    }

    if (!settings.multi_voice_enabled) {
        return splitWholeMessage(stash, spoken, name, deps, false);
    }

    const pieces = [];
    for (const segment of parseMessageSegments(spoken, true)) {
        if (!segment.text || !String(segment.text).trim()) {
            continue;
        }
        const parts = planWholeMessageSplit({
            stash,
            spokenText: segment.text,
            charName: name,
            allowName2Display: Boolean(deps.allowName2Display),
            multiVoice: true,
        });
        if (parts) {
            for (const text of parts) {
                pieces.push({ text, name, segmentType: 'other' });
            }
        } else {
            pieces.push({ text: segment.text, name, segmentType: segment.type });
        }
    }
    return pieces;
}

/**
 * Pieces that are already final in `mes`.
 * While generation is still going, only a newline-closed prefix is used, and
 * a whole-message prefix also drops an unclosed fence or tag when the queue
 * would delete that block once it closes. The result is always a leading run
 * of {@link spokenPieces} for the current text, so a tail that would change
 * earlier lines holds the request.
 * @param {string} mes
 * @param {object} [settings]
 * @param {object} [deps]
 * @param {{generationEnded?: boolean}} [options]
 */
export async function streamingPieces(mes, settings = {}, deps = {}, options = {}) {
    const generationEnded = Boolean(options.generationEnded);
    const text = String(mes ?? '');
    if (settings.narrate_translated_only && !generationEnded) {
        return [];
    }
    if (settings.rvcEnabled && !settings.narrate_by_paragraphs && !generationEnded) {
        return [];
    }

    let source = text;
    if (!generationEnded) {
        source = completeMessagePrefix(text);
        if (!settings.narrate_by_paragraphs) {
            // A cut that lands mid-line is not a finished paragraph.
            source = completeMessagePrefix(holdBackUnclosed(source, settings));
        }
        if (!String(source).trim()) {
            return [];
        }
    }

    let pieces = await spokenPieces(source, settings, deps);
    if (generationEnded) {
        return pieces;
    }
    if (!settings.narrate_by_paragraphs) {
        // The incomplete tail is still in `text`. If it changes earlier output
        // (an unclosed tag or fence the queue will delete), hold the request.
        pieces = leadingPieces(pieces, await spokenPieces(text, settings, deps));
    }
    // A later line can still change this text. Multi-voice collapses newlines
    // and then cuts on quotes, so a finished line is not stable just because a
    // newline followed it. Appending another line must leave the piece as-is.
    const probed = await spokenPieces(`${source}more "q"\n`, settings, deps);
    return leadingPieces(pieces, probed);
}

/**
 * @param {{text: string, segmentType: string}[]} pieces
 * @param {{text: string, segmentType: string}[]} later
 * @returns {{text: string, name: string, segmentType: string}[]}
 */
function leadingPieces(pieces, later) {
    const safe = [];
    for (let i = 0; i < pieces.length; i++) {
        if (later[i]?.text !== pieces[i]?.text || later[i]?.segmentType !== pieces[i]?.segmentType) {
            break;
        }
        safe.push(pieces[i]);
    }
    return safe;
}

/**
 * @param {string} stash
 * @param {string} spoken
 * @param {string} name
 * @param {object} deps
 * @param {boolean} multiVoice
 */
function splitWholeMessage(stash, spoken, name, deps, multiVoice) {
    const parts = planWholeMessageSplit({
        stash,
        spokenText: spoken,
        charName: name,
        allowName2Display: Boolean(deps.allowName2Display),
        multiVoice,
    });
    if (parts) {
        return parts.map(text => ({ text, name, segmentType: 'other' }));
    }
    return [{ text: spoken, name, segmentType: 'other' }];
}

/**
 * @param {string} raw
 * @param {object} settings
 * @param {object} deps
 * @returns {Promise<string>}
 */
async function filteredStash(raw, settings, deps) {
    const prepared = prepareFilteredText(raw, settings, deps);
    if (typeof deps.processText !== 'function') {
        return prepared;
    }
    const processed = await deps.processText(prepared);
    return processed == null ? '' : String(processed);
}

/**
 * @param {string} text
 * @param {string} marker
 * @returns {string}
 */
function cutUnclosedMarker(text, marker) {
    let count = 0;
    let last = -1;
    let from = 0;
    while (from < text.length) {
        const found = text.indexOf(marker, from);
        if (found < 0) {
            break;
        }
        count += 1;
        last = found;
        from = found + marker.length;
    }
    if (count % 2 === 1) {
        return text.slice(0, last);
    }
    return text;
}

/**
 * Same pair regex as the queue's skip_tags. Text from the last unclosed `<`
 * is not final: a later close tag deletes the whole block.
 * @param {string} text
 * @returns {string}
 */
function cutUnclosedTag(text) {
    const re = /<.*?>[\s\S]*?<\/.*?>/g;
    let consumed = 0;
    for (const match of text.matchAll(re)) {
        consumed = match.index + match[0].length;
    }
    const open = text.slice(consumed).indexOf('<');
    if (open < 0) {
        return text;
    }
    return text.slice(0, consumed + open);
}
