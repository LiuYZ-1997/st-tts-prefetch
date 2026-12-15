import assert from 'node:assert/strict';
import test from 'node:test';
import {
    expandTtsJob,
    finalizeTtsText,
    planWholeMessageSplit,
    prepareFilteredText,
    voiceMapKeyFor,
} from '../lib/text-prep.js';

test('paragraph filters match the built-in queue', () => {
    const plain = prepareFilteredText('*waves* Hello', {
        pass_asterisks: false,
        narrate_dialogues_only: false,
    });
    assert.equal(finalizeTtsText(plain, 'Bot', { allowName2Display: true }), 'waves Hello');

    const dialogueOnly = prepareFilteredText('*waves* Hello', {
        pass_asterisks: false,
        narrate_dialogues_only: true,
    });
    assert.equal(finalizeTtsText(dialogueOnly, 'Bot', { allowName2Display: true }), 'Hello');

    const code = prepareFilteredText('before\n```js\nx\n```\nafter', { skip_codeblocks: true });
    assert.equal(finalizeTtsText(code, 'Bot', { allowName2Display: true }), 'before after');

    const indented = prepareFilteredText('keep\n    drop\nkeep2', { skip_codeblocks: true }, { skipIndentedCode: true });
    assert.equal(finalizeTtsText(indented, 'Bot', { allowName2Display: true }), 'keep keep2');

    const keptIndent = prepareFilteredText('keep\n    drop\nkeep2', { skip_codeblocks: true });
    assert.equal(finalizeTtsText(keptIndent, 'Bot', { allowName2Display: true }), 'keep drop keep2');

    const tags = prepareFilteredText('<i>secret</i> visible', { skip_tags: true });
    assert.equal(finalizeTtsText(tags, 'Bot', { allowName2Display: true }), 'visible');
});

test('name strip leaves the leading space the queue leaves', () => {
    assert.equal(finalizeTtsText('Alice: Hi there', 'Alice', { allowName2Display: false }), ' Hi there');
    assert.equal(finalizeTtsText('Alice: Hi there', 'Alice', { allowName2Display: true }), 'Alice: Hi there');
});

test('whole-message split follows line breaks and keeps paragraph order', () => {
    const parts = planWholeMessageSplit({
        stash: 'Alice: Hello there.\n\nSecond paragraph.',
        spokenText: ' Hello there. Second paragraph.',
        charName: 'Alice',
        allowName2Display: false,
        multiVoice: false,
    });
    assert.deepEqual(parts, [' Hello there.', 'Second paragraph.']);

    const trimmed = planWholeMessageSplit({
        stash: 'She said "Hi"\n\nThen left.',
        spokenText: 'She said "Hi" Then left.',
        charName: 'Bot',
        allowName2Display: true,
        multiVoice: true,
    });
    assert.deepEqual(trimmed, ['She said "Hi"', 'Then left.']);

    assert.equal(planWholeMessageSplit({
        stash: 'Only one line',
        spokenText: 'Only one line',
        charName: 'Bot',
        allowName2Display: true,
        multiVoice: false,
    }), null);

    assert.equal(planWholeMessageSplit({
        stash: 'One.\n\nTwo.',
        spokenText: 'not the same string',
        charName: 'Bot',
        allowName2Display: true,
        multiVoice: false,
    }), null);
});

test('expandTtsJob reproduces per-paragraph queue text', async () => {
    const pieces = await expandTtsJob(
        { mes: '*waves* "Hello there."', name: 'Bot' },
        { pass_asterisks: false, narrate_dialogues_only: false, multi_voice_enabled: true },
        { allowName2Display: true, processText: text => text.replaceAll('!', '') },
    );
    assert.deepEqual(pieces, [
        { text: 'waves', name: 'Bot', segmentType: 'other' },
        { text: 'Hello there.', name: 'Bot', segmentType: 'dialogue' },
    ]);
    assert.equal(voiceMapKeyFor('Bot', 'dialogue', true), 'Bot ("Quotes")');
    assert.equal(voiceMapKeyFor('Bot', 'other', false), 'Bot');
});

test('translated narration predicts display_text', async () => {
    const pieces = await expandTtsJob(
        { mes: '原文', extra: { display_text: 'Translated line' }, name: 'Bot' },
        { narrate_translated_only: true, pass_asterisks: true },
        { allowName2Display: true },
    );
    assert.deepEqual(pieces, [{ text: 'Translated line', name: 'Bot', segmentType: 'other' }]);
});

test('an existing segment job is not filtered again', async () => {
    const pieces = await expandTtsJob(
        { mes: 'raw', segmentText: 'already final', segmentType: 'action', name: 'Bot' },
        { pass_asterisks: false },
    );
    assert.deepEqual(pieces, [{ text: 'already final', name: 'Bot', segmentType: 'action' }]);
});
