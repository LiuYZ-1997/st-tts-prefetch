import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyHiddenJob, hiddenSpans, stripOrphanHiddenTags } from '../lib/hidden-blocks.js';

const settings = {
    apply_regex: true,
    regex_pattern: '<selection>[\\s\\S]*?</selection>|<UpdateVariable>[\\s\\S]*?</UpdateVariable>',
    skip_tags: true,
};
const withSelection = fs.readFileSync(new URL('./fixture-daoyuan-selection.txt', import.meta.url), 'utf8');
const plain = fs.readFileSync(new URL('./fixture-daoyuan-plain.txt', import.meta.url), 'utf8');
const rx = /<selection>[\s\S]*?<\/selection>|<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g;
function filter(text) {
    let t = String(text);
    t = t.replace(/<.*?>[\s\S]*?<\/.*?>/g, '').trim();
    t = t.replaceAll('*', '').trim();
    t = t.replace(rx, '').replace(/\s+/g, ' ').trim();
    return t;
}
function playback(raw, messages) {
    const verdict = classifyHiddenJob(raw, messages, settings);
    if (verdict.hidden) return '';
    return stripOrphanHiddenTags(filter(raw), messages, settings);
}

for (const [name, message] of [['selection reply', withSelection], ['plain reply', plain]]) {
    test(`${name}: paragraph mode keeps every story line and drops every hidden line`, () => {
        const kept = [];
        for (const line of message.split('\n').filter(l => l.length)) {
            const out = playback(line, [message]);
            if (out) kept.push(out);
        }
        const story = message
            .replace(/<selection>[\s\S]*?<\/selection>/g, '')
            .split('<UpdateVariable>')[0]
            .split('\n').map(l => l.trim()).filter(Boolean);
        assert.deepEqual(kept, story);
        assert.ok(story.length >= 7);
    });
}

function periodicJobs(message, step) {
    let lastPos = -1;
    let lastPrefix = '';
    const jobs = [];
    const tick = (text, final) => {
        let cut;
        if (!final) {
            cut = text.indexOf('\n\n', lastPos + 1);
            if (cut === -1) cut = text.indexOf('\n', lastPos + 1);
            if (cut === -1) return;
            lastPos = cut;
        } else {
            cut = text.length;
        }
        const prefix = text.substring(0, cut);
        let diff = prefix;
        if (lastPrefix && prefix.indexOf(lastPrefix) !== -1) diff = prefix.replace(lastPrefix, '');
        lastPrefix = prefix;
        jobs.push({ diff, seen: text });
    };
    for (let n = step; n < message.length; n += step) tick(message.slice(0, n), false);
    tick(message, true);
    return jobs;
}

for (const [name, message] of [['selection reply', withSelection], ['plain reply', plain]]) {
    for (const step of [7, 15, 40, 90, 250, 1000]) {
        test(`${name}: periodic diffs step ${step} never speak hidden text`, () => {
            const spoken = [];
            for (const job of periodicJobs(message, step)) {
                const out = playback(job.diff, [job.seen, message]);
                if (out) spoken.push(out);
            }
            const joined = spoken.join(' ');
            assert.doesNotMatch(joined, /UpdateVariable|selection|StatusPlaceHolder|JSONPatch|Analyze|"op"|"path"|<[a-z/]/i);
            const story = message
                .replace(/<selection>[\s\S]*?<\/selection>/g, '')
                .split('<UpdateVariable>')[0]
                .replace(/\s+/g, ' ').trim();
            assert.equal(joined.replace(/\s+/g, ' ').trim(), story);
        });
    }
}

test('a story line that is quoted inside the hidden block is still spoken', () => {
    const message = '今晚月色真美。\n\n<UpdateVariable>\n今晚月色真美。\n</UpdateVariable>';
    // The quoted line appears both in the story and inside the block: keep it.
    const verdict = classifyHiddenJob('"今晚月色真美。"', [message], settings);
    assert.equal(verdict.hidden, false);
});

test('unclosed hidden block during streaming hides its lines', () => {
    const partial = '山风吹过。\n<UpdateVariable>\n<Analyze>\nSome analysis text';
    assert.equal(classifyHiddenJob('Some analysis text', [partial], settings).hidden, true);
    assert.equal(classifyHiddenJob('山风吹过。', [partial], settings).hidden, false);
    assert.ok(hiddenSpans(partial, settings).length === 1);
});

test('orphan closing tags are only stripped when the message has the block', () => {
    const plainMessage = '普通的一句话。</UpdateVariable>';
    assert.equal(stripOrphanHiddenTags('普通的一句话。</UpdateVariable>', [plainMessage], settings), '普通的一句话。</UpdateVariable>');
    assert.equal(stripOrphanHiddenTags('故事结尾。 </UpdateVariable> <StatusPlaceHolderImpl/>', [plain], settings), '故事结尾。');
});
