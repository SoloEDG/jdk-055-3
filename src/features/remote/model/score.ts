import { SLOT_MS, type MusicScore } from "./types";

// 冬日音乐会 · 远端剧场机位的固定乐谱（确定性）。
// BPM=100 → 每拍 600ms = 15 个 40ms 槽；每小节 4 拍 = 2400ms = 60 帧，
// 与 25fps 槽位严格对齐，主唱起拍落在整帧上。

export const SONG_TITLE = "冬日音乐会 · 远端剧场";
export const VOCAL_ENTRY_MS = 12000; // 主唱第一次进拍
export const TRACE_DURATION_MS = 140000;

export function buildScore(durationMs: number = TRACE_DURATION_MS): MusicScore {
  const bpm = 100;
  const beatMs = 60000 / bpm; // 600
  const barMs = beatMs * 4; // 2400
  const downbeatsMs: number[] = [];
  const downbeatFrames: number[] = [];
  // 主唱进入后，每小节第一拍都是“主唱起拍”，直到轨迹结束。
  for (let t = VOCAL_ENTRY_MS; t <= durationMs - barMs; t += barMs) {
    downbeatsMs.push(Math.round(t));
    downbeatFrames.push(Math.round(t / SLOT_MS));
  }
  return { bpm, beatMs, barMs, downbeatsMs, downbeatFrames, vocalEntryMs: VOCAL_ENTRY_MS, title: SONG_TITLE };
}

/** 判断某媒体时刻是否在主唱起拍保护窗内（半宽 ms）。 */
export function nearDownbeat(score: MusicScore, ptsMs: number, protectMs: number): boolean {
  for (const beat of score.downbeatsMs) {
    if (Math.abs(ptsMs - beat) <= protectMs) return true;
    if (beat > ptsMs + protectMs) break;
  }
  return false;
}

/** 返回距离某帧序号最近的起拍帧序号（用于跳帧证据）。 */
export function nearestDownbeatFrame(score: MusicScore, index: number): number | null {
  let best: number | null = null;
  let bestDist = Infinity;
  for (const frame of score.downbeatFrames) {
    const dist = Math.abs(frame - index);
    if (dist < bestDist) {
      bestDist = dist;
      best = frame;
    }
    if (frame > index && best !== null && frame - index > bestDist) break;
  }
  return best;
}
