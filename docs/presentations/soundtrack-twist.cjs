// Synthesizes the soundtrack for the "twist" advert (the incremental edit
// story) as a 16-bit stereo WAV, from the same timeline as the animation.
//
//   node docs/presentations/soundtrack-twist.cjs [out.wav]
const fs = require('fs');
const path = require('path');
const TIMELINE = require('./timeline-twist.cjs');

const SR = 44100;
const tl = TIMELINE.build();
const TAIL = 0.8;
const total = tl.duration + TAIL;
const N = Math.ceil(total * SR);
const L = new Float32Array(N);
const R = new Float32Array(N);
const S = id => tl.byId[id];

let seed = 987654321;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return (seed / 4294967296) * 2 - 1;
};

function add(t, dur, fn, pan = 0, gain = 1) {
  const i0 = Math.round(t * SR);
  const n = Math.round(dur * SR);
  const gl = Math.cos(((pan + 1) * Math.PI) / 4) * gain;
  const gr = Math.sin(((pan + 1) * Math.PI) / 4) * gain;
  for (let j = 0; j < n; j++) {
    const i = i0 + j;
    if (i < 0 || i >= N) continue;
    const v = fn(j / SR, j);
    L[i] += v * gl;
    R[i] += v * gr;
  }
}

function tone(t, freq, dur, gain, opt = {}) {
  const { attack = 0.01, release = 0.25, pan = 0, partials = [[1, 1]] } = opt;
  add(t, dur + release, x => {
    const env = Math.min(1, x / attack) * (x > dur ? Math.max(0, 1 - (x - dur) / release) : 1);
    let v = 0;
    for (const [m, a] of partials) v += Math.sin(2 * Math.PI * freq * m * x) * a;
    return v * env * gain;
  }, pan);
}

function pad(t, dur, notes, gain = 0.014) {
  notes.forEach((f, i) => {
    const pan = notes.length > 1 ? (i / (notes.length - 1)) * 1.2 - 0.6 : 0;
    tone(t, f, dur, gain, { attack: 1.6, release: 2.4, pan, partials: [[1, 1], [2, 0.08]] });
    tone(t + 0.01, f * 1.004, dur, gain * 0.5, { attack: 2.0, release: 2.6, pan: -pan });
  });
}

function bell(t, freq, gain = 0.08, pan = 0) {
  add(t, 2.2, x => {
    const env = Math.exp(-x / 0.55) * Math.min(1, x / 0.004);
    const v = Math.sin(2 * Math.PI * freq * x) * 0.6
      + Math.sin(2 * Math.PI * freq * 2.01 * x) * 0.22
      + Math.sin(2 * Math.PI * freq * 3.92 * x) * 0.1
      + Math.sin(2 * Math.PI * freq * 5.4 * x) * 0.05;
    return v * env * gain;
  }, pan);
}

function click(t, gain = 0.04, pan = 0, thock = 160) {
  add(t, 0.05, x => {
    const env = Math.exp(-x / 0.006);
    return (rand() * 0.7 + Math.sin(2 * Math.PI * thock * x) * 0.5) * env * gain;
  }, pan);
}

function whoosh(t, dur = 0.55, gain = 0.05) {
  let lp = 0;
  add(t, dur + 0.25, x => {
    const env = x < dur ? Math.sin((Math.PI * x) / dur) ** 2 : Math.max(0, 1 - (x - dur) / 0.25);
    lp = lp * 0.9 + rand() * 0.1;
    return lp * env * gain * 9;
  });
}

function boom(t, gain = 0.16) {
  add(t, 1.2, x => {
    const env = Math.exp(-x / 0.35) * Math.min(1, x / 0.01);
    const f = 58 * Math.exp(-x * 1.2) + 34;
    return Math.sin(2 * Math.PI * f * x) * env * gain;
  });
}

function ping(t, freq, gain = 0.06, pan = 0) {
  add(t, 0.9, x => {
    const env = Math.exp(-x / 0.18) * Math.min(1, x / 0.003);
    return (Math.sin(2 * Math.PI * freq * x) + 0.3 * Math.sin(2 * Math.PI * freq * 2 * x)) * env * gain;
  }, pan);
}

// A short downward "glitch" sweep for the moment the edit invalidates the memo.
function glitch(t, gain = 0.05) {
  let phase = 0;
  add(t, 0.35, x => {
    const env = Math.exp(-x / 0.12) * Math.min(1, x / 0.005);
    const f = 880 * Math.exp(-x * 9) + 180;
    phase += (2 * Math.PI * f) / SR;
    return (Math.sin(phase) * 0.6 + rand() * 0.25) * env * gain;
  });
}

// ---- pads, one per chapter ------------------------------------------------
pad(S('intro').start, S('intro').dur + 1.2, [110, 164.81, 261.63]);
pad(S('work').start, S('work').dur + 1.2, [98, 146.83, 220]);
pad(S('fanout').start, S('fanout').dur + 1.2, [130.81, 196, 329.63]);
pad(S('outro').start, 2.6, [87.31, 130.81, 220]);
pad(S('outro').start + 2.4, S('outro').dur - 2.4 + 1.0, [130.81, 196, 261.63, 329.63], 0.017);

// ---- transitions ---------------------------------------------------------
boom(0.35);
bell(2.2, 1046.5, 0.035, 0.4);
for (const s of tl.scenes.slice(1)) whoosh(s.start);

// ---- work: typing, tree growth, edit, reuse -------------------------------
{
  const scene = S('work');
  let t = scene.start + scene.type.start;
  let i = 0;
  for (const ch of scene.type.text) {
    if (ch === ' ') click(t, 0.05, -0.2, 110);
    else click(t, 0.08, -0.2 + (i % 2 ? 0.12 : -0.12), 150 + (i % 5) * 12);
    t += (scene.type.charMs + (ch === ' ' ? scene.type.spaceExtraMs : 0)) / 1000;
    i++;
  }
  // Tree rows: a soft rising tick per node.
  for (let r = 0; r < 10; r++) {
    const tt = scene.start + scene.rowStart + r * scene.rowStep;
    ping(tt, 440 * Math.pow(2, r / 12), 0.035, -0.5 + r * 0.1);
  }
  // The edit: a keystroke, then the invalidation glitch.
  click(scene.start + scene.editTypeAt, 0.12, 0, 190);
  glitch(scene.start + scene.flashAt, 0.06);
  // Reuse: a warm major chord over the surviving tree.
  [523.25, 659.25, 783.99].forEach((f, k) => bell(scene.start + scene.reusedAt + k * 0.08, f, 0.05, -0.3 + k * 0.3));
  // Counters tick, then the comparison bars sweep.
  for (let k = 0; k < 6; k++) click(scene.start + scene.countersAt + k * 0.09, 0.04, 0.2, 300 + k * 20);
  ping(scene.start + scene.barAt, 1046.5, 0.06, 0);
  ping(scene.start + scene.barAt + 0.12, 1318.5, 0.05, 0.2);
}

// ---- fanout: ten chips, then the convergence chord ------------------------
{
  const scene = S('fanout');
  const scale = [523.25, 587.33, 659.25, 698.46, 783.99, 880, 987.77, 1046.5, 1174.66, 1318.51];
  scale.forEach((f, i) => ping(scene.start + scene.chipStart + i * scene.chipStep, f, 0.055, -0.6 + i * 0.13));
  [523.25, 659.25, 783.99, 1046.5].forEach((f, k) => bell(scene.start + scene.converge + k * 0.07, f, 0.06, -0.4 + k * 0.26));
}

// ---- outro ---------------------------------------------------------------
[523.25, 659.25, 783.99, 1046.5].forEach((f, i) => bell(S('outro').start + 0.8 + i * 0.16, f, 0.085, -0.4 + i * 0.26));

// ---- master --------------------------------------------------------------
let peak = 0;
for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
const norm = peak > 0 ? 0.88 / peak : 1;
const fadeStart = tl.duration - 1.2;
for (let i = 0; i < N; i++) {
  const t = i / SR;
  const fade = t > fadeStart ? Math.max(0, 1 - (t - fadeStart) / (total - fadeStart)) : 1;
  L[i] = Math.tanh(L[i] * norm * 1.1) * fade;
  R[i] = Math.tanh(R[i] * norm * 1.1) * fade;
}

const out = process.argv[2] || path.join(__dirname, 'soundtrack-twist.wav');
const buf = Buffer.alloc(44 + N * 4);
buf.write('RIFF', 0);
buf.writeUInt32LE(36 + N * 4, 4);
buf.write('WAVE', 8);
buf.write('fmt ', 12);
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(2, 22);
buf.writeUInt32LE(SR, 24);
buf.writeUInt32LE(SR * 4, 28);
buf.writeUInt16LE(4, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36);
buf.writeUInt32LE(N * 4, 40);
for (let i = 0; i < N; i++) {
  buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), 44 + i * 4);
  buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), 46 + i * 4);
}
fs.writeFileSync(out, buf);
console.log(`wrote ${out} (${total.toFixed(2)}s, peak ${peak.toFixed(3)})`);
