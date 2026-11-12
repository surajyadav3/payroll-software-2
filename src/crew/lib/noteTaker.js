/**
 * The live AI note taker's ears (Meeting Room). Runs only in the host's browser: one speech-to-text
 * stream per meeting, whatever the number of people.
 *
 * Audio: every source (the host's mic, and online each remote participant's audio) is mixed in
 * Web Audio, down-sampled to 16 kHz 16-bit PCM in an AudioWorklet and streamed to Deepgram
 * (nova-3, multilingual — handles English/Hindi code-switching — with speaker diarization).
 * The browser talks to Deepgram directly with a short-lived token from edge function
 * meeting-join, so the meeting puts no load on Supabase. If the connection drops, a new token
 * is fetched and the stream resumes (audio during the gap is lost, not the transcript).
 *
 * onSegment({ at, end, dz, text }): a final piece of speech — wall-clock ms, Deepgram speaker index.
 * onInterim(text): the words being recognised right now ('' when none).
 * onStatus('connecting' | 'listening' | 'paused' | 'reconnecting' | 'error', message?)
 */
const DG_URL = 'wss://api.deepgram.com/v1/listen?' + new URLSearchParams({
    model: 'nova-3',
    language: 'multi',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    punctuate: 'true',
    smart_format: 'true',
    diarize: 'true',
    interim_results: 'true',
    endpointing: '100',
    utterance_end_ms: '1000',
}).toString();

const WORKLET = `
class Pcm16k extends AudioWorkletProcessor {
  constructor() { super(); this.ratio = sampleRate / 16000; this.pos = 0; this.sum = 0; this.n = 0; this.buf = []; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.sum += ch[i]; this.n++; this.pos++;
        if (this.pos >= this.ratio) {
          this.pos -= this.ratio;
          const v = Math.max(-1, Math.min(1, this.sum / this.n));
          this.sum = 0; this.n = 0;
          this.buf.push(v < 0 ? v * 0x8000 : v * 0x7fff);
        }
      }
    }
    if (this.buf.length >= 1600) {            // 100 ms
      const out = Int16Array.from(this.buf); this.buf = [];
      this.port.postMessage(out.buffer, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm16k', Pcm16k);`;

export class NoteTaker {
    constructor({ getToken, onSegment, onInterim, onStatus }) {
        this.getToken = getToken;
        this.onSegment = onSegment;
        this.onInterim = onInterim ?? (() => {});
        this.onStatus = onStatus ?? (() => {});
        this.sources = new Map();
        this.ws = null;
        this.ctx = null;
        this.mix = null;
        this.stopped = true;
        this.paused = false;
        this.connStart = 0;
        this.retry = 0;
        this.keepAlive = null;
    }

    /** Start listening. Call from a click (browsers only start audio after a user gesture). */
    async start() {
        this.stopped = false;
        this.ctx = new AudioContext();
        if (this.ctx.state === 'suspended') await this.ctx.resume();
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
        await this.ctx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        this.mix = this.ctx.createGain();
        const pcm = new AudioWorkletNode(this.ctx, 'pcm16k');
        pcm.port.onmessage = (e) => {
            if (!this.paused && this.ws?.readyState === WebSocket.OPEN) this.ws.send(e.data);
        };
        // The worklet must reach the output to keep running; silent so nothing is heard twice.
        const mute = this.ctx.createGain();
        mute.gain.value = 0;
        this.mix.connect(pcm).connect(mute).connect(this.ctx.destination);
        for (const [id, track] of this.sources) this.attach(id, track);
        await this.connect();
    }

    /** Add an audio source (a MediaStreamTrack): the host's mic, a remote participant. */
    addTrack(id, track) {
        if (!track || this.sources.get(id)?.track === track) return;
        this.removeTrack(id);
        this.sources.set(id, { track, node: null });
        if (this.ctx) this.attach(id, this.sources.get(id));
    }

    removeTrack(id) {
        const s = this.sources.get(id);
        if (s?.node) s.node.disconnect();
        this.sources.delete(id);
    }

    attach(id, s) {
        try {
            const entry = s.track ? s : { track: s };
            entry.node = this.ctx.createMediaStreamSource(new MediaStream([entry.track]));
            entry.node.connect(this.mix);
            this.sources.set(id, entry);
        }
        catch (e) {
            console.warn('note taker: could not add audio', e);
        }
    }

    async connect() {
        if (this.stopped || this.paused) return;
        this.onStatus(this.retry ? 'reconnecting' : 'connecting');
        let token;
        try {
            token = await this.getToken(this.retry > 0);
        }
        catch (e) {
            this.onStatus('error', e?.message || 'The note taker could not start.');
            return this.scheduleRetry();
        }
        if (this.stopped || this.paused) return;
        const ws = new WebSocket(DG_URL, ['bearer', token]);
        ws.binaryType = 'arraybuffer';
        this.ws = ws;
        ws.onopen = () => {
            this.connStart = Date.now();
            this.retry = 0;
            this.onStatus('listening');
            clearInterval(this.keepAlive);
            this.keepAlive = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
            }, 8000);
        };
        ws.onmessage = (e) => this.handle(e.data, this.connStart);
        ws.onclose = () => {
            clearInterval(this.keepAlive);
            if (this.ws === ws) this.ws = null;
            if (!this.stopped && !this.paused) this.scheduleRetry();
        };
        ws.onerror = () => { /* onclose follows */ };
    }

    scheduleRetry() {
        if (this.stopped || this.paused) return;
        this.retry += 1;
        this.onStatus('reconnecting');
        setTimeout(() => void this.connect(), Math.min(1000 * 2 ** Math.min(this.retry, 4), 15000));
    }

    handle(raw, base) {
        let data;
        try {
            data = JSON.parse(raw);
        }
        catch {
            return;
        }
        if (data.type !== 'Results') return;
        const alt = data.channel?.alternatives?.[0];
        if (!alt) return;
        if (!data.is_final) {
            this.onInterim(alt.transcript || '');
            return;
        }
        this.onInterim('');
        const words = alt.words ?? [];
        if (!words.length) {
            if (alt.transcript?.trim()) this.onSegment({ at: base + (data.start ?? 0) * 1000, end: base + ((data.start ?? 0) + (data.duration ?? 0)) * 1000, dz: 0, text: alt.transcript.trim() });
            return;
        }
        // One segment per run of words by the same (diarized) speaker.
        let run = null;
        const flush = () => {
            if (run?.words.length) this.onSegment({ at: base + run.start * 1000, end: base + run.end * 1000, dz: run.dz, text: run.words.join(' ') });
        };
        for (const w of words) {
            const dz = w.speaker ?? 0;
            if (!run || run.dz !== dz) {
                flush();
                run = { dz, start: w.start, end: w.end, words: [] };
            }
            run.words.push(w.punctuated_word || w.word);
            run.end = w.end;
        }
        flush();
    }

    pause() {
        this.paused = true;
        this.onInterim('');
        this.ws?.close();
        this.onStatus('paused');
    }

    resume() {
        if (!this.paused) return;
        this.paused = false;
        this.retry = 0;
        void this.connect();
    }

    stop() {
        this.stopped = true;
        clearInterval(this.keepAlive);
        try {
            if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        }
        catch {
            // closing anyway
        }
        this.ws?.close();
        this.ws = null;
        for (const id of [...this.sources.keys()]) this.removeTrack(id);
        void this.ctx?.close();
        this.ctx = null;
    }
}

/**
 * Who was speaking: LiveKit's active-speaker events, kept as a timeline, give the most likely
 * person for each piece of speech; diarization fills in when nobody was flagged.
 */
export class SpeakerTimeline {
    constructor() {
        this.events = [];   // [{ t, ids: string[] }]
        this.votes = new Map(); // dz -> Map(identity -> ms)
    }

    mark(ids) {
        this.events.push({ t: Date.now(), ids });
        if (this.events.length > 5000) this.events.splice(0, 1000);
    }

    /** identity with the most speaking time in [a, b], learning which diarized voice it is. */
    who(a, b, dz) {
        const time = new Map();
        for (let i = 0; i < this.events.length; i++) {
            const e = this.events[i];
            const next = this.events[i + 1]?.t ?? Date.now();
            const from = Math.max(a, e.t);
            const to = Math.min(b, next);
            if (to <= from) continue;
            for (const id of e.ids) time.set(id, (time.get(id) ?? 0) + (to - from));
        }
        let best = null;
        let ms = 0;
        for (const [id, v] of time) if (v > ms) { best = id; ms = v; }
        if (best) {
            const v = this.votes.get(dz) ?? new Map();
            v.set(best, (v.get(best) ?? 0) + ms);
            this.votes.set(dz, v);
            return best;
        }
        // Nobody flagged (very short phrase): the person this diarized voice usually is.
        const v = this.votes.get(dz);
        if (!v) return null;
        return [...v.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
    }
}
