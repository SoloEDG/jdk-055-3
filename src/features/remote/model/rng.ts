// 确定性伪随机与哈希：轨迹生成、音频合成与节目指纹都不依赖 Math.random / Date。

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 近似正态采样（三次均匀分布求和），用于抖动曲线。 */
export function gaussian(rng: () => number): number {
  return (rng() + rng() + rng() - 1.5) / 1.5; // 均值 0，标准差约 0.39
}

/** FNV-1a 32 位哈希，用于帧/节目确定性指纹。 */
export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function hashNumbers(values: ArrayLike<number>): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < values.length; i++) {
    let v = Math.round(values[i] * 1000) | 0;
    if (v < 0) v += 0x100000000;
    hash ^= v & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 16) & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (v >>> 24) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function hashFrame(frame: {
  targetIndex: number;
  shownIndex: number;
  renderPtsMs: number;
  disposition: string;
  sourceSeq: number | null;
  gapId: string | null;
  downbeat: boolean;
  jump: boolean;
}): number {
  return fnv1a(
    [
      frame.targetIndex,
      frame.shownIndex,
      Math.round(frame.renderPtsMs),
      frame.disposition,
      frame.sourceSeq ?? "-",
      frame.gapId ?? "-",
      frame.downbeat ? 1 : 0,
      frame.jump ? 1 : 0,
    ].join("|"),
  );
}

export function toHex(hash: number): string {
  return hash.toString(16).padStart(8, "0");
}
