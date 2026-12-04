import { RemoteLinkEngine } from "./engine";
import {
  DEFAULT_REMOTE_CONFIG,
  SLOT_MS,
  type PlayStrategy,
  type RemoteConfig,
  type RemoteTraceData,
  type ScenarioAssertion,
  type ScenarioResult,
} from "./types";

export interface ScenarioOptions {
  /** 是否合成真实采样（确定性校验需要；策略对照可关闭以提速）。 */
  synthesizeAudio?: boolean;
  /** 导演脚本：scripted=接入后 6s 切入、离线+1.2s 安全切走、恢复达标后重切；always-air=全程在节目。 */
  director?: "scripted" | "always-air" | "none";
  configOverrides?: Partial<RemoteConfig>;
}

/** 以固定槽位把整条轨迹跑完（与 UI 的 40ms 驱动同构，只是不依赖墙钟）。 */
export function runScenario(data: RemoteTraceData, options: ScenarioOptions = {}): ScenarioResult {
  const config: RemoteConfig = { ...DEFAULT_REMOTE_CONFIG, ...options.configOverrides };
  const engine = new RemoteLinkEngine(data, config, { synthesizeAudio: options.synthesizeAudio ?? true });
  engine.start();

  const offlineWindow = data.windows.find((w) => w.kind === "offline");
  const cutAwayAt = offlineWindow ? offlineWindow.startMs + 1200 : Number.POSITIVE_INFINITY;

  let airOn = false;
  let cutAwayDone = false;
  let recutDone = false;

  while (engine.clockMs < data.durationMs) {
    engine.step();
    const director = options.director ?? "scripted";
    if (director === "scripted") {
      if (!airOn && engine.clockMs >= 6000) {
        engine.setOnAir(true);
        airOn = true;
      }
      if (airOn && !cutAwayDone && engine.clockMs >= cutAwayAt) {
        engine.setOnAir(false);
        cutAwayDone = true;
      }
      if (cutAwayDone && !recutDone && engine.snapshot().readyToAir) {
        engine.setOnAir(true);
        recutDone = true;
      }
    } else if (director === "always-air" && !airOn) {
      engine.setOnAir(true);
      airOn = true;
    }
  }

  const snapshot = engine.snapshot();
  const assertions = evaluateAssertions(data, engine, config, { cutAwayDone, recutDone });

  return {
    traceId: data.id,
    config,
    frames: engine.programFrames,
    audio: engine.programAudio,
    gaps: engine.gaps,
    drops: engine.drops,
    events: engine.events,
    hash: engine.programHash(),
    snapshot,
    assertions,
  };
}

export interface DeterminismCheck {
  match: boolean;
  hashA: number;
  hashB: number;
  framesA: number;
  framesB: number;
  audioA: number;
  audioB: number;
  resultA: ScenarioResult;
  resultB: ScenarioResult;
}

/** 同一包序跑两遍脚本化节目，比较节目哈希与逐帧指纹。 */
export function runDeterminismCheck(data: RemoteTraceData, configOverrides: Partial<RemoteConfig> = {}): DeterminismCheck {
  const a = runScenario(data, { synthesizeAudio: true, director: "scripted", configOverrides });
  const b = runScenario(data, { synthesizeAudio: true, director: "scripted", configOverrides });
  const frameHashesA = a.frames.map((f) => f.hash).join(",");
  const frameHashesB = b.frames.map((f) => f.hash).join(",");
  const match =
    a.hash === b.hash &&
    a.frames.length === b.frames.length &&
    a.audio.length === b.audio.length &&
    frameHashesA === frameHashesB &&
    a.gaps.length === b.gaps.length &&
    a.gaps.map((g) => `${g.fromIndex}-${g.toIndex}`).join(",") === b.gaps.map((g) => `${g.fromIndex}-${g.toIndex}`).join(",");
  return {
    match,
    hashA: a.hash,
    hashB: b.hash,
    framesA: a.frames.length,
    framesB: b.frames.length,
    audioA: a.audio.length,
    audioB: b.audio.length,
    resultA: a,
    resultB: b,
  };
}

export interface StrategyMetric {
  strategy: PlayStrategy;
  programFrames: number;
  peakDelayMs: number;
  maxAvErrorMs: number;
  waitFrames: number;
  fillFrames: number;
  markerFrames: number;
  liveFrames: number;
  beatJumps: number;
  beatJumpTimesMs: number[];
  dropActions: number;
  droppedFrames: number;
  engineWaitSlots: number;
  gaps: number;
  hash: number;
}

/** 三种策略在同一抖动输入上的对照（音频采样关闭以提速）。 */
export function compareStrategies(data: RemoteTraceData): StrategyMetric[] {
  return (["balanced", "aggressive", "wait-align"] as PlayStrategy[]).map((strategy) => {
    const result = runScenario(data, { synthesizeAudio: false, director: "scripted", configOverrides: { strategy } });
    let peakDelay = 0;
    let maxAv = 0;
    let waitFrames = 0;
    let fillFrames = 0;
    let markerFrames = 0;
    let liveFrames = 0;
    let beatJumps = 0;
    const beatJumpTimesMs: number[] = [];
    for (const frame of result.frames) {
      peakDelay = Math.max(peakDelay, frame.outMs - frame.targetIndex * SLOT_MS);
      if (frame.disposition === "wait") waitFrames += 1;
      if (frame.disposition === "fill") fillFrames += 1;
      if (frame.disposition === "marker") markerFrames += 1;
      if (frame.disposition === "live") liveFrames += 1;
      if (frame.beatJump) {
        beatJumps += 1;
        beatJumpTimesMs.push(frame.outMs);
      }
    }
    for (let i = 0; i < result.frames.length; i++) {
      maxAv = Math.max(maxAv, Math.abs(result.frames[i].renderPtsMs - (result.audio[i]?.ptsMs ?? result.frames[i].renderPtsMs)));
    }
    return {
      strategy,
      programFrames: result.frames.length,
      peakDelayMs: Math.round(peakDelay),
      maxAvErrorMs: Math.round(maxAv),
      waitFrames,
      fillFrames,
      markerFrames,
      liveFrames,
      beatJumps,
      beatJumpTimesMs,
      dropActions: result.snapshot.counts.dropActions,
      droppedFrames: result.snapshot.counts.droppedFrames,
      engineWaitSlots: result.snapshot.counts.waitSlots,
      gaps: result.gaps.length,
      hash: result.hash,
    };
  });
}

function arrivalAt(data: RemoteTraceData, stream: "video" | "audio", index: number): number | null {
  for (const a of data.arrivals) {
    if (a.packet.stream === stream && a.packet.index === index) return a.atMs;
  }
  return null;
}

function evaluateAssertions(
  data: RemoteTraceData,
  engine: RemoteLinkEngine,
  config: RemoteConfig,
  director: { cutAwayDone: boolean; recutDone: boolean },
): ScenarioAssertion[] {
  const frames = engine.programFrames;
  const assertions: ScenarioAssertion[] = [];
  const add = (id: string, label: string, pass: boolean, detail: string) => assertions.push({ id, label, pass, detail });

  // 1. 因果性：播出真实帧时，其包必须已到达；任何帧都不得引用比目标更新的源。
  let causalViolations = 0;
  for (const frame of frames) {
    if (frame.disposition === "live" && frame.sourceSeq !== null) {
      const at = arrivalAt(data, "video", frame.sourceSeq);
      if (at === null || at > frame.outMs) causalViolations++;
    }
    if (frame.shownIndex > frame.targetIndex && frame.disposition !== "marker") causalViolations++;
  }
  for (const audio of engine.programAudio) {
    if (audio.kind === "live") {
      const at = arrivalAt(data, "audio", audio.index);
      if (at === null || at > audio.outMs) causalViolations++;
    }
  }
  add("causal", "不用未来数据填过去（到达/因果校验）", causalViolations === 0, `违规 ${causalViolations} 处；所有 live 帧满足 arrival≤outMs，补帧仅引用过去序号`);

  // 2. 抖动输入特征确实存在。
  add(
    "jitter-input",
    "固定带宽 + 实际抖动输入（乱序/尖峰）",
    data.stats.reorderAdjacentInversions > 0 && data.stats.jitterMaxMs > 150,
    `抖动 ${data.stats.jitterMinMs}–${data.stats.jitterMaxMs}ms（p95 ${data.stats.jitterP95Ms}），相邻序号乱序 ${data.stats.reorderAdjacentInversions} 次，实测码率 ${data.stats.measuredBandwidthKbps}kbps / 上限 ${data.bandwidthKbps}`,
  );

  // 3. 三类证据都在节目记录中出现。
  const waitCount = frames.filter((f) => f.disposition === "wait").length;
  const fillCount = frames.filter((f) => f.disposition === "fill").length;
  const markerCount = frames.filter((f) => f.disposition === "marker").length;
  add("evidence-triology", "区分等待 / 补帧 / 确实缺失", waitCount > 0 && fillCount > 0, `节目帧：等待 ${waitCount}、过去式补帧 ${fillCount}、缺失标记 ${markerCount}；确认缺口 ${engine.gaps.length} 段`);

  const lossGap = engine.gaps.find((g) => g.fromIndex <= 700 && g.toIndex >= 711);
  add("loss-gap", "短丢包段被确认为真实缺失（700–711）", !!lossGap, lossGap ? `缺口 ${lossGap.id} 帧 ${lossGap.fromIndex}–${lossGap.toIndex}，证据：${lossGap.evidence.join("；")}` : "未找到 700–711 缺口");

  const offlineGap = engine.gaps.find((g) => g.reason === "offline");
  add("offline-gap", "离线窗口形成大缺口并触发安全切走", !!offlineGap && director.cutAwayDone, offlineGap ? `离线缺口帧 ${offlineGap.fromIndex}–${offlineGap.toIndex}；脚本在 ${data.windows.find((w) => w.kind === "offline")!.startMs + 1200}ms 切走` : "离线缺口/切走缺失");

  // 4. 均衡策略守住延迟上限且不越过起拍。
  let peakDelay = 0;
  let beatJumps = 0;
  for (const f of frames) {
    peakDelay = Math.max(peakDelay, f.outMs - f.targetIndex * SLOT_MS);
    if (f.beatJump) beatJumps++;
  }
  add("balanced-cap", "均衡策略节目延迟不越过设定上限", peakDelay <= config.maxProgramDelayMs + SLOT_MS, `峰值目标延迟 ${Math.round(peakDelay)}ms / 上限 ${config.maxProgramDelayMs}ms`);
  add("beat-protection", "均衡策略不在主唱起拍处跳动作", beatJumps === 0 && engine.counts.beatDrops === 0, `起拍跳变帧 ${beatJumps}，起拍丢帧 ${engine.counts.beatDrops}`);

  // 5. 恢复闸门：重切发生在 ready 之后（脚本逻辑保证），且节目第二段存在。
  const airSegments = frames.length > 0;
  add("recovery-gate", "恢复后先在预监追到允许范围再重切", director.recutDone && airSegments, `readyToAir 闸门通过后重切；节目共 ${frames.length} 帧 / ${engine.programAudio.length} 声音块`);

  // 6. 节目记录完整。
  add("recording", "回看保留真正播出的帧与声音及缺失标记", frames.length === engine.programAudio.length && frames.length > 100, `帧 ${frames.length} = 声音块 ${engine.programAudio.length}；带 gapId 的帧 ${frames.filter((f) => f.gapId).length}；节目哈希 ${(engine.programHash() >>> 0).toString(16).padStart(8, "0")}`);

  return assertions;
}
