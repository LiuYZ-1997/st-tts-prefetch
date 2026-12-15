/**
 * Text shaping that matches SillyTavern's built-in TTS queue
 * (`public/scripts/extensions/tts/index.js`, `processTtsQueue` / `parseMessageSegments`
 * / `joinQuotedBlocks`). TauriTavern's copy adds one optional rule: when skipping
 * code blocks, it also drops lines indented by four spaces. That rule is off unless
 * the caller sets `skipIndentedCode`.
 *
 * Paragraph jobs are split on `\n` before this pipeline runs. A whole-message job
 * runs the pipeline once, then collapses whitespace. Callers that prefetch must
 * reproduce both orders or the cache key will miss and the provider will be billed twice.
 */

const DEFAULT_VOICE_MARKER = '[Default Voice]';

/**
 * Same escape set as SillyTavern `utils.js` `escapeRegex`.
 * @param {string} string
 * @returns {string}
 */
export function escapeRegex(string) {
    return String(string).replace(/[/\-\\^$*+?.()|[\]{}]/g, '\\$&');
}

/**
 * Same parser as SillyTavern `utils.js` `regexFromString`.
 * @param {string} input
 * @returns {RegExp|undefined}
 */
export function regexFromString(input) {
    try {
        const m = String(input).match(/(\/?)(.+)\1([a-z]*)/i);
        if (!m) {
            return;
        }
        if (m[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(m[3])) {
            return new RegExp(input);
        }
        return new RegExp(m[2], m[3]);
    } catch {
        return;
    }
}

/**
 * Outermost quoted spans, copied from the built-in TTS extension.
 * @param {string} text
 * @param {object} [opts]
 * @returns {string}
 */
export function joinQuotedBlocks(text, opts = {}) {
    const {
        separator = ' ... ',
        includeQuotes = true,
        returnEmptyOnNoQuotes = false,
        pairs = [
            ['„', '“'],
            ['“', '”'],
            ['«', '»'],
            ['»', '«'],
            ['‘', '’'],
            ['‚', '‘'],
            ['「', '」'],
            ['『', '』'],
            ['"', '"'],
            ['＂', '＂'],
        ],
    } = opts;

    if (!text || typeof text !== 'string') {
        return text;
    }

    const openToClose = Object.fromEntries(pairs);
    const segments = [];
    const stack = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const top = stack[stack.length - 1];
        if (top && ch === top.expectedClose) {
            const finished = stack.pop();
            if (stack.length === 0) {
                segments.push(text.slice(finished.start, i + 1));
            }
            continue;
        }
        if (openToClose[ch]) {
            stack.push({ opener: ch, expectedClose: openToClose[ch], start: i });
        }
    }

    if (!segments.length) {
        return returnEmptyOnNoQuotes ? '' : text;
    }

    const cleaned = includeQuotes ? segments : segments.map(segment => segment.slice(1, -1));
    return cleaned.join(separator);
}

/**
 * Multi-voice split, copied from the built-in TTS extension.
 * With multi-voice off, the whole string is one "other" segment and is not trimmed again.
 * @param {string} text
 * @param {boolean} multiVoice
 * @returns {{type: string, text: string}[]}
 */
export function parseMessageSegments(text, multiVoice) {
    if (!multiVoice) {
        return [{ type: 'other', text }];
    }

    const segments = [];
    const segmentRegex = /(\*[^*]*?\*)|(".*?")|(\u201C.*?\u201D)|(\u00AB.*?\u00BB)|(\u300C.*?\u300D)|(\u300E.*?\u300F)|(\uFF02.*?\uFF02)/gim;
    let lastIndex = 0;
    let match;
    segmentRegex.lastIndex = 0;

    while ((match = segmentRegex.exec(text)) !== null) {
        if (match.index > lastIndex) {
            const otherText = text.substring(lastIndex, match.index).trim();
            if (otherText && otherText.length > 0) {
                segments.push({ type: 'other', text: otherText });
            }
        }

        const matchedText = match[0];
        let segmentType = 'other';
        let content = '';
        if (match[1]) {
            segmentType = 'action';
            content = matchedText.slice(1, -1);
        } else if (match[2] || match[3] || match[4] || match[5] || match[6] || match[7]) {
            segmentType = 'dialogue';
            content = matchedText.slice(1, -1);
        }
        content = content.trim();
        if (content.length > 0) {
            segments.push({ type: segmentType, text: content });
        }
        lastIndex = match.index + matchedText.length;
    }

    if (lastIndex < text.length) {
        const otherText = text.substring(lastIndex).trim();
        if (otherText.length > 0) {
            segments.push({ type: 'other', text: otherText });
        }
    }

    if (segments.length === 0 && text.trim().length > 0) {
        segments.push({ type: 'other', text: text.trim() });
    }
    return segments;
}

/**
 * Non-empty lines, using the same split as `narrate_by_paragraphs` (`split('\n')`, drop `length === 0`).
 * @param {string} text
 * @returns {string[]}
 */
export function splitNonEmptyLines(text) {
    return String(text ?? '').split('\n').filter(line => line.length > 0);
}

/**
 * Filters applied before `provider.processText`.
 * @param {string} raw
 * @param {object} settings TTS extension settings
 * @param {object} [deps]
 * @returns {string}
 */
export function prepareFilteredText(raw, settings = {}, deps = {}) {
    const substitute = deps.substituteParams || (value => value);
    const parseRegex = deps.regexFromString || regexFromString;
    let text = substitute(String(raw ?? ''));

    if (settings.skip_codeblocks) {
        if (deps.skipIndentedCode) {
            text = text.replace(/^\s{4}.*$/gm, '').trim();
        }
        text = text.replace(/```.*?```/gs, '').trim();
        text = text.replace(/~~~.*?~~~/gs, '').trim();
    }

    if (settings.skip_tags) {
        text = text.replace(/<.*?>[\s\S]*?<\/.*?>/g, '').trim();
    }

    if (!settings.pass_asterisks) {
        text = settings.narrate_dialogues_only
            ? text.replace(/\*[^*]*?(\*|$)/g, '').trim()
            : text.replaceAll('*', '').trim();
    }

    if (settings.apply_regex && settings.regex_pattern) {
        const regex = parseRegex(settings.regex_pattern);
        if (regex) {
            text = text.replace(regex, '').replace(/\s+/g, ' ').trim();
        }
    }

    if (settings.narrate_quoted_only) {
        const separator = deps.separator || ' ... ';
        text = joinQuotedBlocks(text, { separator, includeQuotes: true });
    }

    text = text.replace(/!\[.*?]\([^)]*\)/g, '');
    return text;
}

/**
 * Collapse whitespace, then strip a leading "Name:" the way the queue does
 * (no second trim, so a leading space can remain).
 * @param {string} text
 * @param {string} [charName]
 * @param {{allowName2Display?: boolean}} [opts]
 * @returns {string}
 */
export function finalizeTtsText(text, charName, opts = {}) {
    let out = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (charName && !opts.allowName2Display) {
        out = out.replace(new RegExp(`^${escapeRegex(charName)}:`, 'gm'), '');
    }
    return out;
}

/**
 * Voice-map key the queue passes as the third `generateTts` argument.
 * @param {string} charName
 * @param {string} segmentType
 * @param {boolean} multiVoice
 * @returns {string}
 */
export function voiceMapKeyFor(charName, segmentType, multiVoice) {
    if (!multiVoice || charName === DEFAULT_VOICE_MARKER) {
        return charName;
    }
    if (segmentType === 'dialogue') {
        return `${charName} ("Quotes")`;
    }
    if (segmentType === 'action') {
        return `${charName} (*Text inside asterisks*)`;
    }
    return `${charName} (Other text)`;
}

/**
 * When paragraph narration is off, one `generateTts` call receives the whole
 * collapsed message. If that string still came from several lines, speak the
 * lines separately instead of synthesizing the whole message at once.
 * Returns null when this call is not that whole-message case.
 * @param {object} args
 * @param {string} args.stash Post-`processText` text, newlines still present
 * @param {string} args.spokenText Text the queue passed to `generateTts`
 * @param {string} [args.charName]
 * @param {boolean} [args.allowName2Display]
 * @param {boolean} [args.multiVoice]
 * @returns {string[]|null}
 */
export function planWholeMessageSplit({ stash, spokenText, charName, allowName2Display, multiVoice }) {
    const lines = splitNonEmptyLines(stash);
    if (lines.length < 2) {
        return null;
    }
    const full = finalizeTtsText(stash, charName, { allowName2Display });
    const expected = multiVoice ? full.trim() : full;
    if (expected !== spokenText) {
        return null;
    }

    const parts = [];
    for (let i = 0; i < lines.length; i++) {
        let piece = finalizeTtsText(lines[i], i === 0 ? charName : '', { allowName2Display });
        if (multiVoice) {
            piece = piece.trim();
        }
        if (piece.trim()) {
            parts.push(piece);
        }
    }
    return parts.length > 1 ? parts : null;
}

/**
 * Predict the `generateTts` texts a not-yet-processed queue job will produce.
 * Jobs that already carry `segmentText` are returned as-is: the queue will not
 * filter them again.
 * @param {object} job
 * @param {object} settings
 * @param {object} [deps]
 * @returns {Promise<{text: string, name: string, segmentType: string}[]>}
 */
export async function expandTtsJob(job, settings = {}, deps = {}) {
    if (job?.segmentText && job?.segmentType) {
        return [{
            text: job.segmentText,
            name: job.name,
            segmentType: job.segmentType,
        }];
    }

    const sourceText = settings.narrate_translated_only
        ? (job?.extra?.display_text || job?.mes || '')
        : (job?.mes ?? '');
    const prepared = prepareFilteredText(sourceText, settings, deps);
    let processed = prepared;
    if (typeof deps.processText === 'function') {
        processed = await deps.processText(prepared);
    }
    const finalized = finalizeTtsText(processed, job?.name, {
        allowName2Display: Boolean(deps.allowName2Display),
    });
    if (!String(finalized).trim()) {
        return [];
    }
    const segments = parseMessageSegments(finalized, Boolean(settings.multi_voice_enabled));
    return segments
        .filter(segment => segment.text && String(segment.text).trim())
        .map(segment => ({
            text: segment.text,
            name: job?.name,
            segmentType: segment.type,
        }));
}

/**
 * A queue job whose raw text spans several lines (a periodic "read while
 * streaming" diff that jumped to a later blank line, or the rest of a reply
 * that finished faster than the 1 s tick) is narrated as one request even with
 * "narrate by paragraphs" on. Plan one piece per raw line instead.
 *
 * Each line runs through `expandJob` on its own (same filters as a paragraph
 * job). The split is used only when every piece appears, in order, in the text
 * the queue would speak for the whole job, so a line split never speaks
 * anything the whole job would not.
 * @param {object} job raw or segmented queue job (`mes` holds the raw text)
 * @param {string} wholeText text the queue speaks (or would speak) for the job
 * @param {function(object): Promise<{text: string}[]>} expandJob
 * @returns {Promise<string[]|null>}
 */
export async function planLineSplit(job, wholeText, expandJob) {
    if (!job || typeof expandJob !== 'function' || job.mes == null) {
        return null;
    }
    const lines = splitNonEmptyLines(job.mes).filter(line => line.trim());
    if (lines.length < 2) {
        return null;
    }
    const parts = [];
    for (const line of lines) {
        const lineJob = { ...job, mes: line };
        delete lineJob.segmentText;
        delete lineJob.segmentType;
        if (lineJob.extra && lineJob.extra.display_text != null) {
            lineJob.extra = { ...lineJob.extra, display_text: line };
        }
        const pieces = await expandJob(lineJob);
        for (const piece of pieces || []) {
            if (piece?.text && String(piece.text).trim()) {
                parts.push(String(piece.text));
            }
        }
    }
    if (parts.length < 2) {
        return null;
    }
    const norm = value => String(value ?? '').replace(/\s+/g, '');
    const whole = norm(wholeText);
    let cursor = 0;
    for (const part of parts) {
        const needle = norm(part);
        const at = whole.indexOf(needle, cursor);
        if (!needle || at < 0) {
            return null;
        }
        cursor = at + needle.length;
    }
    return parts;
}

export { DEFAULT_VOICE_MARKER };
