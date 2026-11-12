import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoteTaker, SpeakerTimeline } from '../../src/crew/lib/noteTaker.js';

// Meeting Room (20261105_1): how Deepgram results become transcript segments, and who said them.

function taker() {
    const segs = [];
    const interim = [];
    const t = new NoteTaker({ getToken: async () => 'x', onSegment: (s) => segs.push(s), onInterim: (x) => interim.push(x) });
    return { t, segs, interim };
}

test('a final result splits into one segment per run of the same speaker', () => {
    const { t, segs } = taker();
    t.handle(JSON.stringify({
        type: 'Results', is_final: true, start: 0, duration: 4,
        channel: { alternatives: [{ transcript: 'Sales were up. Good. Thanks', words: [
            { word: 'sales', punctuated_word: 'Sales', start: 0.1, end: 0.4, speaker: 0 },
            { word: 'were', punctuated_word: 'were', start: 0.4, end: 0.6, speaker: 0 },
            { word: 'up', punctuated_word: 'up.', start: 0.6, end: 0.9, speaker: 0 },
            { word: 'good', punctuated_word: 'Good.', start: 1.5, end: 1.8, speaker: 1 },
            { word: 'thanks', punctuated_word: 'Thanks', start: 2.5, end: 2.9, speaker: 0 },
        ] }] },
    }), 10_000);
    assert.deepEqual(segs.map((s) => [s.dz, s.text]), [[0, 'Sales were up.'], [1, 'Good.'], [0, 'Thanks']]);
    assert.equal(segs[0].at, 10_100);
    assert.equal(segs[1].end, 11_800);
});

test('interim results only update the live line; empty finals add nothing', () => {
    const { t, segs, interim } = taker();
    t.handle(JSON.stringify({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'kal tak', words: [] }] } }), 0);
    t.handle(JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: '', words: [] }] } }), 0);
    t.handle('not json', 0);
    t.handle(JSON.stringify({ type: 'Metadata' }), 0);
    assert.deepEqual(interim, ['kal tak', '']);
    assert.equal(segs.length, 0);
});

test('speaker timeline picks whoever talked most in the window and learns the diarized voice', () => {
    const tl = new SpeakerTimeline();
    const realNow = Date.now;
    try {
        let now = 1000;
        Date.now = () => now;
        tl.mark(['priya']);
        now = 3000;
        tl.mark(['priya', 'ravi']);
        now = 3500;
        tl.mark(['ravi']);
        now = 6000;
        tl.mark([]);
        now = 10_000;
        assert.equal(tl.who(1000, 3000, 0), 'priya');
        assert.equal(tl.who(3200, 6000, 1), 'ravi');
        // A short phrase while nobody was flagged: the person voice 1 usually is.
        assert.equal(tl.who(7000, 7300, 1), 'ravi');
        assert.equal(tl.who(7000, 7300, 5), null);
    }
    finally {
        Date.now = realNow;
    }
});
