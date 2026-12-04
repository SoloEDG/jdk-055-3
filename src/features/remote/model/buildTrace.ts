import {
  SLOT_MS,
  type LinkEventDTO,
  type LinkWindow,
  type RemotePacket,
  type RemoteTraceData,
  type TraceStats,
} from "./types";
import { buildScore, TRACE_DURATION_MS } from "./score";
import { gaussian, mulberry32 } from "./rng";

// 固定的“一段实际抖动输入”：JITTER-01。
// 所有随机量都来自带种子的 PRNG，因此任何人/任何机器重新生成都会得到同一包序、
// 同一到达时刻与同一条抖动曲线——这是“重复同一包序得到相同节目”的输入基础。

export const TRACE_ID = "JITTER-01";
export const TRACE_LABEL = "实测抖动段 JITTER-01 · 140s · 25fps · 4Mbps 链路";
const SEED = 0x5eed_0551;
const BANDWIDTH_KBPS = 2500; // 固定带宽（≈2.5 Mbps）
const BASE_DELAY_MS = 90; // 编码 + 传播固定延迟
const DRIFT_RATE = 0.0026; // 远端时钟缓慢漂移（演示压缩到可观察的 ~2.6ms/s）

// 短丢包段：采集时刻 28.000–28.480s，帧序号 700–711（视频+音频各 12 包）。
const LOSS_START_INDEX = 700;
const LOSS_END_INDEX = 711;
// 远端离线窗口：104.000–116.000s，帧序号 2600–2899（300 帧 / 12s）。
const OFFLINE_START_INDEX = 2600;
const OFFLINE_END_INDEX = 2899;

/** 抖动尖峰区间（帧序号 → 额外延迟 ms），模拟真实网络的突发抖动与乱序。 */
const SPIKES: Array<[number, number, number]> = [
  // [起始帧, 结束帧, 基础额外延迟]
  [140, 150, 175], // 5.6–6.0s 大尖峰 → 明显乱序、迟到但可救回的等待
  [448, 456, 140], // 17.9–18.2s
  [1040, 1120, 55], // 41.6–44.8s 抖动簇
  [1490, 1520, 150], // 59.6–60.8s（贴近 60.0s 起拍帧 1500）
  [1555, 1575, 130], // 62.2–63.0s（贴近 62.4s 起拍帧 1560）
  [1620, 1640, 150], // 64.8–65.6s（贴近 64.8s 起拍帧 1620）
  [1740, 1760, 160], // 69.6–70.4s（贴近 69.6s 起拍帧 1740）
  [2190, 2210, 120], // 87.6–88.4s
];

function spikeExtra(index: number, rng: () => number): number {
  for (const [start, end, base] of SPIKES) {
    if (index >= start && index <= end) {
      const envelope = Math.sin(((index - start) / (end - start || 1)) * Math.PI); // 中间最强
      return base * (0.55 + 0.45 * envelope) + rng() * 70;
    }
  }
  return 0;
}

/** 远端录制时钟相对本地基准的漂移量（ms）：缓慢斜坡 + 低频游走。 */
export function driftOffsetAt(captureMs: number): number {
  const seconds = captureMs / 1000;
  return captureMs * DRIFT_RATE + 38 * Math.sin(seconds / 19) + 14 * Math.sin(seconds / 7.3 + 1.3);
}

/**
 * 52–100s 的漂移堆积区间：远端时钟缓慢超前，使该段到达相对播放位持续提前，
 * 接收缓冲抬高（正弦包络，峰值约 240ms，中心在 ~76s，正好覆盖 60–72s 的主唱起拍簇）。
 * 这正是“长时间等齐 vs 一直丢旧帧”两难的输入来源；窗口外回到 0，不影响离线/恢复段。
 */
function clockLeadMs(captureMs: number): number {
  // 52–100s 的慢漂移包络（正弦钟形，峰值约 200ms）。
  const u = (captureMs - 52000) / (100000 - 52000);
  const bell = u > 0 && u < 1 ? 200 * Math.sin(Math.PI * u) : 0;
  // 60–72s 主唱起拍簇上叠加一个强堆积浪（高斯，峰值约 380ms），
  // 模拟漂移在起拍密集段把接收缓冲抬高——朴素丢帧策略会在此大块跳过起拍。
  const surge = 380 * Math.exp(-((captureMs - 66000) ** 2) / (2 * 11000 ** 2));
  return bell + surge + 10 * Math.sin(captureMs / 7000) * (bell > 0 || surge > 40 ? 1 : 0);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export function buildRemoteTrace(): RemoteTraceData {
  const score = buildScore(TRACE_DURATION_MS);
  const frameCount = Math.floor(TRACE_DURATION_MS / SLOT_MS); // 3500
  const rng = mulberry32(SEED);
  const audioRng = mulberry32(SEED ^ 0xa710);

  const windows: LinkWindow[] = [
    {
      id: "gap-loss-01",
      kind: "loss-burst",
      label: "短丢包段（序号 700–711，约 0.48s）",
      startMs: LOSS_START_INDEX * SLOT_MS,
      endMs: (LOSS_END_INDEX + 1) * SLOT_MS,
      startIndex: LOSS_START_INDEX,
      endIndex: LOSS_END_INDEX,
      packetCount: (LOSS_END_INDEX - LOSS_START_INDEX + 1) * 2,
    },
    {
      id: "link-offline-01",
      kind: "offline",
      label: "远端离线（104.0–116.0s，12s 无包）",
      startMs: OFFLINE_START_INDEX * SLOT_MS,
      endMs: (OFFLINE_END_INDEX + 1) * SLOT_MS,
      startIndex: OFFLINE_START_INDEX,
      endIndex: OFFLINE_END_INDEX,
      packetCount: (OFFLINE_END_INDEX - OFFLINE_START_INDEX + 1) * 2,
    },
  ];

  const linkEvents: LinkEventDTO[] = [
    { atMs: windows[1].startMs, state: "down", label: "模拟远端链路中断" },
    { atMs: windows[1].endMs, state: "up", label: "模拟远端链路恢复" },
  ];

  const jitterProfile: number[] = [];
  const packets: RemotePacket[] = [];
  const arrivals: RemoteTraceData["arrivals"] = [];
  const videoArrivalAt = new Map<number, number>();

  let walk = 0;
  let linkBusyUntil = 0;
  let totalBytes = 0;
  let deliveredBytes = 0;
  let lostPackets = 0;
  let offlinePackets = 0;

  const serializeMs = (sizeBytes: number) => (sizeBytes * 8 * 1000) / (BANDWIDTH_KBPS * 1000);

  for (let i = 0; i < frameCount; i++) {
    const captureMs = i * SLOT_MS;
    const ptsMs = Math.round(captureMs + driftOffsetAt(captureMs));
    const downbeat = score.downbeatFrames.includes(i);

    // —— 视频包大小：关键帧每 25 帧一个，码率有确定性波动 ——
    const isKey = i % 25 === 0;
    const videoSize = isKey ? 23500 + Math.floor(rng() * 4200) : 8100 + Math.floor(rng() * 2700);
    const audioSize = 600 + Math.floor(audioRng() * 90);

    // —— 抖动曲线（视频主曲线，带随机游走与尖峰）——
    walk = Math.max(-12, Math.min(78, walk + gaussian(rng) * 15));
    const jitter = Math.max(2, Math.round(16 + rng() * 20 + walk * 0.55 + spikeExtra(i, rng)));
    jitterProfile.push(jitter);

    const inLoss = i >= LOSS_START_INDEX && i <= LOSS_END_INDEX;
    const inOffline = i >= OFFLINE_START_INDEX && i <= OFFLINE_END_INDEX;

    const videoPacket: RemotePacket = {
      index: i,
      stream: "video",
      ptsMs,
      captureMs,
      sizeBytes: videoSize,
      downbeat,
      lost: inLoss,
      offline: inOffline,
    };
    const audioPacket: RemotePacket = {
      index: i,
      stream: "audio",
      ptsMs,
      captureMs,
      sizeBytes: audioSize,
      downbeat: false,
      lost: inLoss,
      offline: inOffline,
    };
    packets.push(videoPacket, audioPacket);
    totalBytes += videoSize + audioSize;
    if (inLoss) lostPackets += 2;
    if (inOffline) offlinePackets += 2;

    // —— 固定带宽 FIFO 整形 + 传播 + 抖动，决定每个包的到达时刻 ——
    for (const packet of [videoPacket, audioPacket]) {
      if (packet.lost || packet.offline) continue; // 被丢弃 / 离线期间根本没有发出
      const serial = serializeMs(packet.sizeBytes);
      const txStart = Math.max(linkBusyUntil, captureMs);
      const txFinish = txStart + serial;
      linkBusyUntil = txFinish;
      let extraJitter: number;
      if (packet.stream === "video") {
        extraJitter = jitter;
      } else {
        const audioSpike = spikeExtra(i, audioRng) * 0.55;
        extraJitter = Math.max(2, Math.round(13 + audioRng() * 16 + walk * 0.4 + audioSpike));
      }
      // 到达时刻不得早于采集时刻（因果下限）；漂移超前只抵消部分网络驻留，
      // 表现为接收缓冲水位变化，而不是包在采集前到达。
      const atMs = Math.max(captureMs + 1, Math.round(txFinish + BASE_DELAY_MS + extraJitter - clockLeadMs(captureMs)));
      arrivals.push({ atMs, packet });
      deliveredBytes += packet.sizeBytes;
      if (packet.stream === "video") videoArrivalAt.set(i, atMs);
    }
  }

  // 到达序列按到达时刻排序（引擎消费用）；乱序统计基于“按录制序号的到达时刻”。
  const productionOrderArrivals = [...arrivals].sort((a, b) => {
    const ai = a.packet.stream === "video" ? 0 : 1;
    const bi = b.packet.stream === "video" ? 0 : 1;
    if (a.packet.index !== b.packet.index) return a.packet.index - b.packet.index;
    return ai - bi;
  });
  let inversions = 0;
  let prevVideoAt: number | null = null;
  for (const a of productionOrderArrivals) {
    if (a.packet.stream !== "video") continue;
    const at = videoArrivalAt.get(a.packet.index)!;
    if (prevVideoAt !== null && at < prevVideoAt) inversions++;
    prevVideoAt = at;
  }

  const sortedJitter = [...jitterProfile].sort((a, b) => a - b);
  const stats: TraceStats = {
    totalPackets: packets.length,
    deliveredPackets: arrivals.length,
    lostPackets,
    offlinePackets,
    videoFrames: frameCount,
    reorderAdjacentInversions: inversions,
    jitterMinMs: sortedJitter[0],
    jitterMedianMs: percentile(sortedJitter, 50),
    jitterP95Ms: percentile(sortedJitter, 95),
    jitterMaxMs: sortedJitter[sortedJitter.length - 1],
    measuredBandwidthKbps: Math.round((totalBytes * 8) / TRACE_DURATION_MS * 10) / 10,
    driftEndOffsetMs: Math.round(driftOffsetAt(TRACE_DURATION_MS)),
  };

  arrivals.sort((a, b) => a.atMs - b.atMs || a.packet.index - b.packet.index);

  return {
    id: TRACE_ID,
    label: TRACE_LABEL,
    seed: SEED,
    durationMs: TRACE_DURATION_MS,
    fps: 25,
    bandwidthKbps: BANDWIDTH_KBPS,
    baseDelayMs: BASE_DELAY_MS,
    driftPpm: Math.round(DRIFT_RATE * 1_000_000),
    score,
    jitterProfile,
    windows,
    linkEvents,
    packets,
    arrivals,
    stats,
  };
}

let cached: RemoteTraceData | null = null;
/** 应用运行时使用的固定轨迹（模块内单例，保证 UI 与校验同源）。 */
export function getRemoteTrace(): RemoteTraceData {
  if (!cached) cached = buildRemoteTrace();
  return cached;
}
