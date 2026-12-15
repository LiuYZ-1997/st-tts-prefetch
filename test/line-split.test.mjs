import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { createPrefetchController } from '../lib/controller.js';
import { expandTtsJob, planLineSplit } from '../lib/text-prep.js';
import { classifyHiddenJob, stripOrphanHiddenTags } from '../lib/hidden-blocks.js';

// Regression for 1.0.7 on the phone: periodic "read while streaming" queues a
// diff that can span several paragraphs (the tick jumps to the next blank line,
// or the reply ends before the 1 s tick caught up). With "narrate by
// paragraphs" on, that diff went out as ONE request (843 chars, 47.8 s).

const settings = {
    apply_regex: true,
    regex_pattern: '<selection>[\\s\\S]*?</selection>|<UpdateVariable>[\\s\\S]*?</UpdateVariable>',
    skip_tags: true,
    pass_asterisks: false,
    narrate_by_paragraphs: true,
    multi_voice_enabled: false,
};
const message = fs.readFileSync(new URL('./fixture-daoyuan-plain.txt', import.meta.url), 'utf8');
const messages = [message];

// Same shape as index.js filterHiddenForPlayback with the per-job raw override.
function hiddenFilter(raw, processed) {
    for (const candidate of [raw, processed]) {
        if (candidate != null && classifyHiddenJob(candidate, messages, settings).hidden) {
            return '';
        }
    }
    let out = stripOrphanHiddenTags(processed, messages, settings);
    if (out.includes('\n')) {
        out = out.split('\n').filter(line => !classifyHiddenJob(line, messages, settings).hidden).join('\n');
    }
    return out;
}
const expandJob = job => expandTtsJob(job, settings, {
    allowName2Display: true,
    processText: value => hiddenFilter(job.mes, value),
});

const lines = message.split('\n');
const hiddenStart = lines.findIndex(line => line.trim() === '<UpdateVariable>');
const storyLines = lines.slice(0, hiddenStart).filter(line => line.trim());
// Periodic remainder: the last story paragraphs plus the hidden block.
const tailStory = storyLines.slice(-4);
const diff = tailStory.join('\n\n') + '\n\n' + lines.slice(hiddenStart).join('\n');
const longest = Math.max(...storyLines.map(line => line.length));

test('fixture has story before the hidden block', () => {
    assert.ok(hiddenStart > 0);
    assert.ok(tailStory.length === 4);
});

test('stripOrphanHiddenTags keeps line breaks', () => {
    assert.equal(stripOrphanHiddenTags('第一段。\n</UpdateVariable>\n第二段。  <StatusPlaceHolderImpl/>', messages, settings), '第一段。\n第二段。');
});

test('a multi-paragraph diff is planned one line per piece, hidden lines dropped', async () => {
    const whole = (await expandJob({ name: 'Bot', mes: diff }))[0].text;
    assert.ok(whole.length > longest, 'the whole diff is longer than any paragraph');
    const parts = await planLineSplit({ name: 'Bot', mes: diff }, whole, expandJob);
    assert.ok(parts, 'split planned');
    assert.equal(parts.length, 4);
    for (const part of parts) {
        assert.ok(part.length <= longest);
        assert.doesNotMatch(part, /[<>{}]|"op"|JSONPatch|UpdateVariable/);
    }
    assert.equal(parts.join('').replace(/\s+/g, ''), whole.replace(/\s+/g, ''));
});

test('line split is refused when a piece is not in the whole text', async () => {
    const parts = await planLineSplit({ name: 'Bot', mes: 'one\ntwo' }, 'one', async job => [{ text: job.mes }]);
    assert.equal(parts, null);
});

test('paragraph mode: periodic diffs are synthesized one paragraph per request', async () => {
    const calls = [];
    const controller = createPrefetchController();
    const provider = {};
    async function callOriginal(text) {
        calls.push(text);
        await new Promise(resolve => setTimeout(resolve, 20));
        return new Response(new Blob([text], { type: 'audio/wav' }));
    }
    const whole = (await expandJob({ name: 'Bot', mes: diff }))[0].text;
    const nextDiff = storyLines.slice(0, 3).join('\n');
    const nextWhole = (await expandJob({ name: 'Bot', mes: nextDiff }))[0].text;
    // The queue turns the raw diff into one segment job before generateTts.
    const currentJob = { name: 'Bot', mes: diff, segmentText: whole, segmentType: 'other', id: 7 };
    const queue = [{ name: 'Bot', mes: nextDiff, id: 7 }];
    const first = await controller.onGenerate({
        provider,
        text: whole,
        voiceId: 'v',
        voiceMapKey: 'Bot',
        concurrency: 4,
        narrateByParagraphs: true,
        multiVoice: false,
        allowName2Display: true,
        charName: 'Bot',
        queue,
        currentJob,
        callOriginal,
        expandJob,
        resolveVoice: async () => ({ voiceId: 'v', voiceMapKey: 'Bot' }),
    });
    const firstText = await (await first.blob()).text();
    assert.equal(firstText.replace(/\s+/g, ''), tailStory[0].replace(/\s+/g, ''));
    assert.equal(calls.includes(whole), false, 'whole diff never requested');
    assert.equal(calls.includes(nextWhole), false, 'upcoming diff never requested whole');
    assert.equal(queue.length, 3 + 3, 'rest of the diff + next diff split per line');
    assert.ok(queue.every(job => job.segmentText && job.segmentText.length <= longest));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(calls.length >= 4, 'prefetch ran ahead');
    for (const text of calls) {
        assert.ok(text.length <= longest, 'one paragraph per request: ' + text.length);
    }
    assert.equal(new Set(calls).size, calls.length, 'no paragraph billed twice');
});
