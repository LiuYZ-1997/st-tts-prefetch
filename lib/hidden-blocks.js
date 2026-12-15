/**
 * Hidden blocks the built-in queue fails to remove.
 *
 * Paragraph narration splits the message on newlines before each line is
 * filtered, so a multiline `<UpdateVariable>` block is never removed and every
 * inner line is spoken. Periodic "read while streaming" queues diffs instead;
 * a diff that starts at `<selection>` and ends inside the block leaves the
 * orphan `</selection>`, and the final diff leaves `</UpdateVariable>` plus a
 * trailing `<StatusPlaceHolderImpl/>`.
 *
 * The raw job text (`mes`) still holds the original lines, so a job is hidden
 * when every raw line is a tag/JSON line, sits inside a hidden block of its
 * message, or has nothing speakable. Story lines are kept. When a job mixes
 * story and orphan hidden tags, only the orphan tags are cut from the text.
 */

import { regexFromString } from './text-prep.js';

const BLOCK_NAMES = ['selection', 'UpdateVariable'];
const INNER_TAG_LINE = /^<\/?(?:Analyze|JSONPatch)\s*>$/i;
const PLACEHOLDER_LINE = /^<StatusPlaceHolderImpl\s*\/>$/i;
const ORPHAN_CLOSE = /<\/(?:selection|UpdateVariable)\s*>/gi;
const PLACEHOLDER_ANY = /<StatusPlaceHolderImpl\s*\/>/gi;
const SPEAKABLE = /[\p{L}\p{N}]/u;

function lineRanges(message) {
    const lines = [];
    let start = 0;
    const text = String(message ?? '');
    for (let i = 0; i <= text.length; i++) {
        if (i === text.length || text[i] === '\n') {
            lines.push({ start, end: i, text: text.slice(start, i) });
            start = i + 1;
        }
    }
    return lines;
}

/**
 * Hidden block spans of a message: matches of the TTS regex, plus blocks named
 * in that regex whose closing tag has not arrived (streaming) — hidden to the end.
 */
export function hiddenSpans(message, settings = {}) {
    const text = String(message ?? '');
    const spans = [];
    let pattern = '';
    if (settings.apply_regex && settings.regex_pattern) {
        const re = regexFromString(settings.regex_pattern);
        if (re) {
            pattern = re.source;
            const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
            try {
                for (const m of text.matchAll(new RegExp(re.source, flags))) {
                    if (m[0].length) {
                        spans.push([m.index, m.index + m[0].length]);
                    }
                }
            } catch {
                // Bad pattern: fall through to the named blocks below.
            }
        }
    }
    for (const name of BLOCK_NAMES) {
        if (pattern && !pattern.includes(name)) {
            continue;
        }
        const open = new RegExp(`<${name}\\s*>`, 'gi');
        const close = new RegExp(`</${name}\\s*>`, 'gi');
        let cursor = 0;
        while (cursor < text.length) {
            open.lastIndex = cursor;
            const o = open.exec(text);
            if (!o) {
                break;
            }
            close.lastIndex = o.index + o[0].length;
            const c = close.exec(text);
            if (c) {
                cursor = c.index + c[0].length;
                continue;
            }
            spans.push([o.index, text.length]);
            break;
        }
    }
    return spans;
}

function covered(spans, start, end) {
    return spans.some(([a, b]) => start >= a && end <= b);
}

function hiddenLine(line, spans) {
    const raw = line.text;
    const t = raw.trim();
    if (!t) {
        return true;
    }
    if (!SPEAKABLE.test(t)) {
        return true;
    }
    if (INNER_TAG_LINE.test(t) || PLACEHOLDER_LINE.test(t)) {
        return true;
    }
    const lead = raw.length - raw.trimStart().length;
    const s = line.start + lead;
    return covered(spans, s, s + t.length);
}

/**
 * @param {string} rawMes raw job text (one line, a periodic diff, or a whole message)
 * @param {string[]} messages candidate chat message texts
 * @param {object} settings TTS settings
 * @returns {{hidden: boolean, text?: string, reason?: string}}
 */
export function classifyHiddenJob(rawMes, messages, settings = {}) {
    const raw = String(rawMes ?? '');
    if (!raw.trim()) {
        return { hidden: false };
    }
    const rawLines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    if (!rawLines.length) {
        return { hidden: false };
    }
    if (rawLines.every(t => !SPEAKABLE.test(t) || INNER_TAG_LINE.test(t) || PLACEHOLDER_LINE.test(t))) {
        return { hidden: true, reason: 'tag-or-json-line' };
    }
    for (const message of messages || []) {
        const mes = String(message ?? '');
        if (!mes) {
            continue;
        }
        const spans = hiddenSpans(mes, settings);
        const lines = lineRanges(mes);
        // Whole raw lines of the job must be lines of the message.
        const hits = [];
        let allFound = true;
        for (const t of rawLines) {
            const found = lines.filter(l => l.text.trim() === t);
            if (!found.length) {
                allFound = false;
                break;
            }
            hits.push(found);
        }
        if (!allFound) {
            continue;
        }
        const everyLineHidden = hits.every(found => found.every(l => hiddenLine(l, spans)));
        if (everyLineHidden) {
            return { hidden: true, reason: 'inside-hidden-block' };
        }
        return { hidden: false };
    }
    return { hidden: false };
}

/**
 * Cut orphan hidden closing tags and placeholders left behind by the filters.
 * Only when the message really contains that hidden block.
 */
export function stripOrphanHiddenTags(text, messages, settings = {}) {
    let out = String(text ?? '');
    const list = (messages || []).map(m => String(m ?? ''));
    const hasPlaceholder = list.some(m => /<StatusPlaceHolderImpl\s*\/>/i.test(m));
    if (hasPlaceholder) {
        out = out.replace(PLACEHOLDER_ANY, ' ');
    }
    const hasBlock = list.some(m => hiddenSpans(m, settings).length > 0);
    if (hasBlock) {
        out = out.replace(ORPHAN_CLOSE, ' ');
    }
    // Keep line breaks: callers split the processed text on newlines (whole
    // message split, line split). The queue collapses whitespace afterwards.
    return out
        .split('\n')
        .map(line => line.replace(/[^\S\n]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
}
