import assert from 'node:assert/strict';
import test from 'node:test';
import { installProviderBindCapture, looksLikeTtsProvider } from '../lib/provider-bind.js';
import {
    completeMessagePrefix,
    spokenPieces,
    streamPrefetchAllowed,
    streamingPieces,
} from '../lib/stream-prefetch.js';
import {
    expandTtsJob,
    finalizeTtsText,
    parseMessageSegments,
    planWholeMessageSplit,
    prepareFilteredText,
} from '../lib/text-prep.js';

const hidden = [
    'Hello there.',
    '',
    '<UpdateVariable>',
    '{"hp": 1}',
    '</UpdateVariable>',
    '',
    '<Analyze>',
    'mood: calm',
    '</Analyze>',
    '',
    'Next sentence. Still the same paragraph.',
].join('\n');

function deps(extra = {}) {
    return {
        charName: 'Bot',
        allowName2Display: true,
        processText: async value => value,
        ...extra,
    };
}

/**
 * Texts the built-in queue ends up passing to generateTts, then the prefetch
 * controller. Paragraph mode: split on newline, drop empty lines, filter each
 * line. Whole-message mode: filter once, and split into lines only when the
 * controller's planWholeMessageSplit accepts that call.
 */
async function queueTexts(mes, settings, jobDeps) {
    if (settings.narrate_by_paragraphs) {
        const texts = [];
        for (const line of String(mes).split('\n')) {
            if (line.length === 0) continue;
            const pieces = await expandTtsJob({
                mes: line,
                name: jobDeps.charName || '',
                extra: jobDeps.extra,
            }, settings, jobDeps);
            texts.push(...pieces.map(piece => piece.text));
        }
        return texts;
    }
    const raw = settings.narrate_translated_only
        ? (jobDeps.extra?.display_text || mes)
        : mes;
    if (settings.rvcEnabled) {
        const pieces = await expandTtsJob({
            mes: raw,
            name: jobDeps.charName || '',
            extra: jobDeps.extra,
        }, settings, jobDeps);
        return pieces.map(piece => piece.text);
    }
    const prepared = prepareFilteredText(raw, settings, jobDeps);
    const stash = jobDeps.processText ? await jobDeps.processText(prepared) : prepared;
    const spoken = finalizeTtsText(stash, jobDeps.charName || '', {
        allowName2Display: Boolean(jobDeps.allowName2Display),
    });
    if (!String(spoken).trim()) return [];
    if (!settings.multi_voice_enabled) {
        const parts = planWholeMessageSplit({
            stash,
            spokenText: spoken,
            charName: jobDeps.charName || '',
            allowName2Display: Boolean(jobDeps.allowName2Display),
            multiVoice: false,
        });
        return parts || [spoken];
    }
    const texts = [];
    for (const segment of parseMessageSegments(spoken, true)) {
        const parts = planWholeMessageSplit({
            stash,
            spokenText: segment.text,
            charName: jobDeps.charName || '',
            allowName2Display: Boolean(jobDeps.allowName2Display),
            multiVoice: true,
        });
        if (parts) texts.push(...parts);
        else if (String(segment.text).trim()) texts.push(segment.text);
    }
    return texts;
}

async function assertGrowthMatchesQueue(mes, settings, jobDeps) {
    const finalTexts = await queueTexts(mes, settings, jobDeps);
    const ended = await streamingPieces(mes, settings, jobDeps, { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), finalTexts);
    let acc = '';
    for (const ch of mes) {
        acc += ch;
        const early = await streamingPieces(acc, settings, jobDeps, { generationEnded: false });
        assert.ok(early.length <= finalTexts.length, acc);
        for (let i = 0; i < early.length; i++) {
            assert.equal(early[i].text, finalTexts[i], acc);
        }
    }
}

test('an unfinished sentence is not synthesized', async () => {
    const settings = { narrate_by_paragraphs: true, pass_asterisks: true };
    const partial = 'Hello there. This sentence is still being written';
    assert.equal(completeMessagePrefix(partial), '');
    assert.deepEqual(await streamingPieces(partial, settings, deps(), { generationEnded: false }), []);
    const ended = await streamingPieces(partial, settings, deps(), { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), [partial]);
});

test('paragraph narration speaks hidden blocks line by line, including while streaming', async () => {
    const settings = {
        narrate_by_paragraphs: true,
        pass_asterisks: true,
        skip_tags: true,
        skip_codeblocks: true,
    };
    const jobDeps = deps();
    await assertGrowthMatchesQueue(hidden, settings, jobDeps);
    const early = await streamingPieces(hidden, settings, jobDeps, { generationEnded: false });
    assert.deepEqual(early.map(piece => piece.text), [
        'Hello there.',
        '<UpdateVariable>',
        '{"hp": 1}',
        '</UpdateVariable>',
        '<Analyze>',
        'mood: calm',
        '</Analyze>',
    ]);
    const writing = await streamingPieces(
        'Hello there.\n\n<UpdateVariable>\n{"hp": 1}',
        settings,
        jobDeps,
        { generationEnded: false },
    );
    assert.deepEqual(writing.map(piece => piece.text), ['Hello there.', '<UpdateVariable>']);
});

test('whole-message narration drops a closed hidden block and waits for an open one', async () => {
    const settings = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        skip_tags: true,
        skip_codeblocks: true,
    };
    const jobDeps = deps();
    await assertGrowthMatchesQueue(hidden, settings, jobDeps);
    const ended = await streamingPieces(hidden, settings, jobDeps, { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), [
        'Hello there.',
        'Next sentence. Still the same paragraph.',
    ]);
    const open = [
        'Hello there.',
        '',
        '<UpdateVariable>',
        '{"hp": 1}',
    ].join('\n');
    const whileOpen = await streamingPieces(open, settings, jobDeps, { generationEnded: false });
    assert.deepEqual(whileOpen.map(piece => piece.text), ['Hello there.']);
    assert.equal(whileOpen.some(piece => piece.text.includes('hp')), false);
});

test('whole-message narration keeps hidden blocks when skip tags is off', async () => {
    const settings = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        skip_tags: false,
    };
    const jobDeps = deps();
    await assertGrowthMatchesQueue(hidden, settings, jobDeps);
    const ended = await spokenPieces(hidden, settings, jobDeps);
    assert.equal(ended.some(piece => piece.text.includes('UpdateVariable')), true);
    assert.equal(ended.some(piece => piece.text.includes('Analyze')), true);
});

test('an unclosed fence is held back only when the queue would delete it', async () => {
    const mes = 'Hello there.\n\n```\nstill coding';
    const skipping = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        skip_codeblocks: true,
    };
    const held = await streamingPieces(mes, skipping, deps(), { generationEnded: false });
    assert.deepEqual(held.map(piece => piece.text), ['Hello there.']);
    const speaking = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        skip_codeblocks: false,
    };
    const shown = await streamingPieces(`${mes}\n`, speaking, deps(), { generationEnded: false });
    assert.equal(shown.some(piece => piece.text.includes('```')), true);
    const closed = 'Hello there.\n\n```\ncode\n```\n\nAfter.\n';
    const after = await streamingPieces(closed, skipping, deps(), { generationEnded: false });
    assert.deepEqual(after.map(piece => piece.text), ['Hello there.', 'After.']);
    assert.equal(after.some(piece => piece.text.includes('code')), false);
});

test('processText and the name prefix match the queue, including the leftover space', async () => {
    const settings = { narrate_by_paragraphs: true, pass_asterisks: false };
    const jobDeps = deps({
        allowName2Display: false,
        processText: async value => value.replaceAll('there', 'THERE'),
    });
    const mes = 'Bot: Hello there.\n\n*waves* Next line.';
    await assertGrowthMatchesQueue(mes, settings, jobDeps);
    const ended = await streamingPieces(mes, settings, jobDeps, { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), [' Hello THERE.', 'waves Next line.']);
});

test('multi-voice whole messages split into the lines the controller will request', async () => {
    const settings = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        multi_voice_enabled: true,
    };
    const mes = 'Alpha line.\n\nHe said "hello" softly.\n';
    const jobDeps = deps();
    await assertGrowthMatchesQueue(mes, settings, jobDeps);
    const early = await streamingPieces('Alpha line.\n\nHe said "hello', settings, jobDeps, { generationEnded: false });
    assert.deepEqual(early.map(piece => piece.text), []);
    const ended = await streamingPieces(mes, settings, jobDeps, { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), ['Alpha line. He said', 'hello', 'softly.']);
    assert.equal(ended[1].segmentType, 'dialogue');
});

test('paragraph mode does not wait for a whole-message split', async () => {
    const settings = {
        narrate_by_paragraphs: true,
        pass_asterisks: true,
        multi_voice_enabled: true,
    };
    const mes = 'Alpha line.\n\nHe said "hello" softly.';
    await assertGrowthMatchesQueue(mes, settings, deps());
    const ended = await streamingPieces(mes, settings, deps(), { generationEnded: true });
    assert.equal(ended[0].text, 'Alpha line.');
    assert.equal(ended.some(piece => piece.text === 'hello'), true);
});

test('RVC whole-message playback is one string, so streaming waits until the end', async () => {
    const settings = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        rvcEnabled: true,
    };
    const mes = 'Alpha line.\n\nBeta line.';
    assert.deepEqual(await streamingPieces(`${mes}\n`, settings, deps(), { generationEnded: false }), []);
    const ended = await streamingPieces(mes, settings, deps(), { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), ['Alpha line. Beta line.']);
});

test('translated-only text is sent when generation ends, not from the raw stream', async () => {
    const settings = {
        narrate_by_paragraphs: false,
        pass_asterisks: true,
        narrate_translated_only: true,
    };
    const jobDeps = deps({ extra: { display_text: 'Translated line.\n\nSecond line.' } });
    const partial = '原文还在写。\n\n';
    assert.deepEqual(await streamingPieces(partial, settings, jobDeps, { generationEnded: false }), []);
    const ended = await streamingPieces('原文结束', settings, jobDeps, { generationEnded: true });
    assert.deepEqual(ended.map(piece => piece.text), ['Translated line.', 'Second line.']);
});

test('indented code is omitted only when the live entry strips it', async () => {
    const mes = 'Hello there.\n\n    hidden code\n\nAfter.\n';
    const stripping = {
        narrate_by_paragraphs: true,
        pass_asterisks: true,
        skip_codeblocks: true,
    };
    const kept = await streamingPieces(mes, stripping, deps(), { generationEnded: false });
    assert.deepEqual(kept.map(piece => piece.text), ['Hello there.', 'hidden code', 'After.']);
    const dropped = await streamingPieces(mes, stripping, deps({ skipIndentedCode: true }), { generationEnded: false });
    assert.deepEqual(dropped.map(piece => piece.text), ['Hello there.', 'After.']);
});

test('stream prefetch skips user messages, periodic playback, and a stopped generation', () => {
    const message = { mes: 'Hello\n', is_user: false, is_system: false };
    const flags = {
        enabled: true,
        ttsEnabled: true,
        autoGeneration: true,
        generationActive: true,
    };
    assert.equal(streamPrefetchAllowed(message, flags), true);
    assert.equal(streamPrefetchAllowed({ ...message, is_user: true }, flags), false);
    assert.equal(streamPrefetchAllowed({ ...message, is_system: true }, flags), false);
    assert.equal(streamPrefetchAllowed({ mes: '...' }, flags), false);
    assert.equal(streamPrefetchAllowed(message, { ...flags, periodicStreaming: true }), false);
    assert.equal(streamPrefetchAllowed(message, { ...flags, autoGeneration: false }), false);
    assert.equal(streamPrefetchAllowed(message, { ...flags, stopped: true }), false);
    assert.equal(streamPrefetchAllowed(message, { ...flags, quietOrImpersonate: true }), false);
    assert.equal(streamPrefetchAllowed(message, { ...flags, generationActive: false }), false);
    assert.equal(streamPrefetchAllowed(message, {
        ...flags,
        generationActive: false,
        generationEnded: true,
    }), true);
});

test('provider construction is visible through bind without importing the TTS entry', () => {
    const seen = [];
    const restore = installProviderBindCapture(provider => seen.push(provider));
    try {
        class SampleProvider {
            constructor() {
                this.handler = function onKey() {}.bind(this);
            }
            generateTts() {}
            getVoice() {}
        }
        const sample = new SampleProvider();
        assert.equal(seen[0], sample);
        assert.equal(looksLikeTtsProvider(sample), true);
        const ignored = {};
        function plain() {}
        plain.bind(ignored);
        assert.equal(seen.length, 1);
        class EdgeLike {
            generateTts() {}
            getVoice() {}
            loadSettings() {
                this.onSettingsChange.bind(this);
            }
            onSettingsChange() {}
        }
        const edge = new EdgeLike();
        assert.equal(seen.length, 1);
        edge.loadSettings();
        assert.equal(seen.at(-1), edge);
    } finally {
        restore();
    }
});
