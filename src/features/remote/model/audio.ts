import { AUDIO_BLOCK_SAMPLES, AUDIO_SAMPLE_RATE, SLOT_MS, type MusicScore } from "./types";
import { buildScore, VOCAL_ENTRY_MS } from "./score";
import { hashNumbers, mulberry32 } from "./rng";

// 远端节目的确定性声音：每个 40ms 音频块由乐谱参数实时合成，
// 同一帧序号在任何环境下都得到同样的采样；丢包时只允许用“过去”的块做 PLC。

const SR = AUDIO_SAMPLE_RATE;
const BLOCK = AUDIO_BLOCK_SAMPLES;

// 和弦进行 Am - F - C - G（每小节一个和弦）。
const CHORDS: Array<{ bass: number; notes: number[] }> = [
  { bass: 55.0, notes: [220.0, 261.63, 329.63] }, // Am
  { bass: 43.65, notes: [174.61, 220.0, 261.63] }, // F
  { bass: 65.41, notes: [261.63, 329.63, 392.0] }, // C
  { bass: 49.0, notes: [196.0, 246.94, 293.66] }, // G
];

// 主唱旋律（相对每拍的音高序列，0 表示休止）；以小节为单位循环。
const VOCAL_MELODY: number[][] = [
  [440.0, 0, 523.25, 0, 659.25, 0, 587.33, 0],
  [523.25, 0, 587.33, 0, 659.25, 659.25, 523.25, 0],
  [392.0, 0, 523.25, 0, 659.25, 0, 783.99, 0],
  [587.33, 0, 523.25, 0, 493.88, 0, 440.0, 0],
];

function env(t: number, start: number, attack: number, decay: number, sustain = 0.0): number {
  const x = t - start;
  if (x < 0) return 0;
  if (x < attack) return x / attack;
  const d = x - attack;
  if (d < decay) return 1 - (d / decay) * (1 - sustain);
  return Math.max(0, sustain) * Math.exp(-(d - decay) * 2.2);
}

function addTone(
  out: Float32Array,
  t0: number,
  durSec: number,
  freq: number,
  gain: number,
  kind: "sine" | "triangle" | "vocal",
  vibrato = 0,
) {
  const startSample = Math.max(0, Math.floor(t0 * SR));
  for (let n = startSample; n < BLOCK; n++) {
    const t = n / SR;
    if (t < t0 || t > t0 + durSec) continue;
    const lt = t - t0;
    let phase = 2 * Math.PI * freq * lt;
    if (vibrato > 0) phase += Math.sin(2 * Math.PI * 5.5 * lt) * vibrato;
    let sample: number;
    if (kind === "sine") sample = Math.sin(phase);
    else if (kind === "triangle") sample = (2 / Math.PI) * Math.asin(Math.sin(phase));
    else sample = Math.sin(phase) + 0.32 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase);
    const a = Math.min(1, lt / 0.012);
    const r = Math.min(1, (durSec - lt) / 0.03);
    out[n] += sample * gain * a * r;
  }
}

function addKick(out: Float32Array, t0: number, gain: number) {
  const startSample = Math.max(0, Math.floor(t0 * SR));
  for (let n = startSample; n < BLOCK; n++) {
    const lt = n / SR - t0;
    if (lt < 0 || lt > 0.12) continue;
    const f = 120 * Math.exp(-lt * 28) + 48;
    const phase = 2 * Math.PI * f * lt;
    out[n] += Math.sin(phase) * Math.exp(-lt * 22) * gain;
  }
}

function addHat(out: Float32Array, t0: number, gain: number, seed: number) {
  const rng = mulberry32(seed ^ 0x9e3779b9);
  const startSample = Math.max(0, Math.floor(t0 * SR));
  let prev = 0;
  for (let n = startSample; n < BLOCK; n++) {
    const lt = n / SR - t0;
    if (lt < 0 || lt > 0.05) continue;
    const noise = rng() * 2 - 1;
    const hp = noise - prev * 0.86; // 简易高通
    prev = noise;
    out[n] += hp * Math.exp(-lt * 90) * gain;
  }
}

/** 合成第 index 个 40ms 块（index 与视频帧序号对齐）。 */
export function renderAudioBlock(index: number, score: MusicScore = buildScore()): Float32Array {
  const out = new Float32Array(BLOCK);
  const tStart = (index * SLOT_MS) / 1000;
  const beat = score.beatMs / 1000; // 0.6s
  const bar = score.barMs / 1000; // 2.4s
  const barIndex = Math.floor(tStart / bar);
  const chord = CHORDS[barIndex % CHORDS.length];
  const tInBar = tStart - barIndex * bar;

  // 节拍器式底鼓 + 踩镲：每拍。
  for (let b = 0; b < 4; b++) {
    const beatT = barIndex * bar + b * beat;
    if (beatT + 0.12 >= tStart && beatT < tStart + SLOT_MS / 1000 + 0.04) {
      addKick(out, beatT - tStart, 0.5);
      addHat(out, beatT - tStart + 0.3 * beat, 0.12, index * 131 + b);
    }
  }

  // 贝斯：每小节根音，两拍一次。
  for (const bt of [0, 1.2]) {
    const noteT = barIndex * bar + bt;
    if (noteT + 0.6 >= tStart && noteT < tStart + 0.08) {
      addTone(out, noteT - tStart, 0.55, chord.bass, 0.34, "triangle");
    }
  }

  // 和弦铺底：每拍一个轻柔拨弦。
  for (let b = 0; b < 4; b++) {
    const noteT = barIndex * bar + b * beat;
    if (noteT + 0.35 >= tStart && noteT < tStart + 0.08) {
      for (const f of chord.notes) addTone(out, noteT - tStart, 0.34, f, 0.05, "triangle");
    }
  }

  // 主唱：12s 进入，按八分音符动机演唱，强拍（小节首拍）加重——主唱起拍。
  if (tStart + SLOT_MS / 1000 > VOCAL_ENTRY_MS / 1000) {
    const eighth = beat / 2; // 0.3s
    const vocalBar = Math.max(0, Math.floor((tStart - VOCAL_ENTRY_MS / 1000) / bar));
    const motif = VOCAL_MELODY[vocalBar % VOCAL_MELODY.length];
    for (let e = 0; e < 8; e++) {
      const noteT = VOCAL_ENTRY_MS / 1000 + vocalBar * bar + e * eighth;
      const f = motif[e];
      if (!f) continue;
      if (noteT + eighth >= tStart && noteT < tStart + 0.08) {
        const downbeat = e === 0;
        addTone(out, noteT - tStart, eighth * 0.95, f, downbeat ? 0.26 : 0.17, "vocal", 0.012);
        if (downbeat) addTone(out, noteT - tStart, eighth * 1.4, f / 2, 0.1, "sine");
      }
    }
  }

  // 块首尾淡入淡出，消除拼接咔哒声。
  const fade = Math.min(480, BLOCK >> 2); // 10ms
  for (let n = 0; n < fade; n++) out[n] *= n / fade;
  for (let n = BLOCK - fade; n < BLOCK; n++) out[n] *= (BLOCK - n) / fade;

  // 软限幅。
  for (let n = 0; n < BLOCK; n++) {
    const v = out[n];
    out[n] = Math.tanh(v * 1.4) * 0.9;
  }
  return out;
}

/**
 * 过去式丢包隐藏（PLC）：只重复/衰减“已经播出过”的块，绝不使用未来样本。
 * concealCount 表示这是连续第几个补帧块（用于衰减与确定性安慰噪声）。
 */
export function concealAudioBlock(lastPast: Float32Array | null, concealCount: number, seed: number): Float32Array {
  const out = new Float32Array(BLOCK);
  if (lastPast) {
    const gain = Math.pow(0.82, Math.min(concealCount, 12));
    for (let n = 0; n < BLOCK; n++) out[n] = lastPast[n] * gain;
  }
  // 极轻的确定性 comfort noise，避免完全死寂。
  const rng = mulberry32(seed ^ (concealCount * 2654435761));
  for (let n = 0; n < BLOCK; n++) out[n] += (rng() * 2 - 1) * 0.006 * Math.pow(0.9, concealCount);
  const fade = 240;
  for (let n = 0; n < fade; n++) out[n] *= n / fade;
  for (let n = BLOCK - fade; n < BLOCK; n++) out[n] *= (BLOCK - n) / fade;
  return out;
}

export function silenceAudioBlock(): Float32Array {
  return new Float32Array(BLOCK);
}

export function audioHash(samples: Float32Array): number {
  return hashNumbers(samples);
}

/** 把若干 40ms 块编码为 16-bit PCM WAV（环境无关，浏览器/Node 均可）。 */
export function encodeWav(blocks: Float32Array[]): Uint8Array {
  const total = blocks.reduce((sum, b) => sum + b.length, 0);
  const buffer = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + total * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, AUDIO_SAMPLE_RATE, true);
  view.setUint32(28, AUDIO_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, total * 2, true);
  let offset = 44;
  for (const block of blocks) {
    for (let i = 0; i < block.length; i++) {
      const s = Math.max(-1, Math.min(1, block[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Uint8Array(buffer);
}
