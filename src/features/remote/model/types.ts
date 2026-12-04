// 模拟远端机位（REMOTE CAM）接入管线的核心领域类型。
// 整个核心是确定性的：同样的轨迹包序 + 同样的配置 + 同样的导演动作，
// 必须产出完全相同的节目记录（帧、声音块、证据与哈希）。

export const SLOT_MS = 40; // 输出槽位：25 fps，与全片 timecode 的 25 帧基准一致
export const AUDIO_SAMPLE_RATE = 48000;
export const AUDIO_BLOCK_SAMPLES = 1920; // 40ms @48k，与一个视频槽对齐

/** 播出帧的处置类别（证据三分法 + 真实帧）。 */
export type FrameDisposition =
  | "live" // 收到对应包并按时播出（真实帧）
  | "wait" // 目标包未到，播放时钟等待，画面保持上一真实帧
  | "fill" // 超过等待预算仍缺失，仅用过去数据补帧（重复上一帧 / 音频 PLC）
  | "marker"; // 确认的缺失段，播出明确的“信号缺失”标记画面

/** 播放策略：均衡（推荐）/ 激进丢帧（对照）/ 严格等齐（对照）。 */
export type PlayStrategy = "balanced" | "aggressive" | "wait-align";

export type LinkState = "up" | "down";

export type PlayoutPhase =
  | "priming" // 接入后预缓冲，尚未开始出帧
  | "playing" // 正常连续播出
  | "waiting" // 发生 underrun 等待
  | "filling" // 过去数据补帧中
  | "catchup" // 离线恢复后在预监快速追到允许范围
  | "ended";

export type EventCategory =
  | "admit"
  | "arrival-gap"
  | "wait"
  | "fill"
  | "gap"
  | "drop"
  | "link"
  | "catchup"
  | "policy"
  | "ready";

export type EventSeverity = "info" | "ok" | "warn" | "error";

export interface RemoteConfig {
  /** 接入前设定：最大可接受节目延迟（ms，端到端，采集→播出）。 */
  maxProgramDelayMs: number;
  /** 接入前设定：最大可接受音画误差（ms）。 */
  avToleranceMs: number;
  /** 固定带宽（kbps），轨迹整形与占用统计使用。 */
  bandwidthKbps: number;
  /** 播放策略。 */
  strategy: PlayStrategy;
  /** 目标缓冲时长（ms），均衡策略的稳态水位。 */
  targetBufferMs: number;
  /** 单个缺失帧允许的等待预算（ms），超时才进入补帧/缺失确认。 */
  waitBudgetMs: number;
  /** 主唱起拍保护窗（ms，半宽），窗内不允许丢帧跳过起拍。 */
  beatProtectMs: number;
}

export const DEFAULT_REMOTE_CONFIG: RemoteConfig = {
  maxProgramDelayMs: 800,
  avToleranceMs: 120,
  bandwidthKbps: 2500,
  strategy: "balanced",
  targetBufferMs: 300,
  waitBudgetMs: 120,
  beatProtectMs: 100,
};

export interface MusicScore {
  bpm: number;
  beatMs: number;
  barMs: number;
  /** 主唱起拍（强拍）时刻列表（ms，远端音乐时间轴）。 */
  downbeatsMs: number[];
  /** 主唱起拍对应的视频帧序号（i = t / 40）。 */
  downbeatFrames: number[];
  vocalEntryMs: number;
  title: string;
}

export interface RemotePacket {
  /** 流内序号（视频=帧序号，音频=块序号，二者一一对应）。 */
  index: number;
  stream: "video" | "audio";
  /** 远端录制时钟打的时间戳（ms，含缓慢漂移）。 */
  ptsMs: number;
  /** 仿真用的本地采集时刻（ms，无漂移基准），用于真实端到端延迟度量。 */
  captureMs: number;
  sizeBytes: number;
  /** 该视频帧是否落在主唱起拍保护点。 */
  downbeat: boolean;
  /** 轨迹注入：该包被网络丢弃（短丢包段），永远不会到达。 */
  lost: boolean;
  /** 轨迹注入：该包处于远端离线窗口，链路中断期间不发送。 */
  offline: boolean;
}

export interface Arrival {
  /** 本地时钟上的到达时刻（ms）。 */
  atMs: number;
  packet: RemotePacket;
}

export interface LinkWindow {
  id: string;
  kind: "loss-burst" | "offline";
  label: string;
  startMs: number;
  endMs: number;
  startIndex: number;
  endIndex: number;
  packetCount: number;
}

export interface LinkEventDTO {
  atMs: number;
  state: LinkState;
  label: string;
}

export interface TraceStats {
  totalPackets: number;
  deliveredPackets: number;
  lostPackets: number;
  offlinePackets: number;
  videoFrames: number;
  reorderAdjacentInversions: number;
  jitterMinMs: number;
  jitterMedianMs: number;
  jitterP95Ms: number;
  jitterMaxMs: number;
  measuredBandwidthKbps: number;
  driftEndOffsetMs: number;
}

/** 可直接序列化为 JSON 的“一段实际抖动输入”。 */
export interface RemoteTraceData {
  id: string;
  label: string;
  seed: number;
  durationMs: number;
  fps: number;
  bandwidthKbps: number;
  baseDelayMs: number;
  driftPpm: number;
  score: MusicScore;
  /** 每个视频帧的单向抖动采样（ms）——实际抖动输入曲线。 */
  jitterProfile: number[];
  windows: LinkWindow[];
  linkEvents: LinkEventDTO[];
  packets: RemotePacket[];
  arrivals: Arrival[];
  stats: TraceStats;
}

/** 一个已确认的真实缺失段（序号缺口 + 证据）。 */
export interface MissingGap {
  id: string;
  stream: "video" | "audio" | "mux";
  fromIndex: number;
  toIndex: number;
  ptsFromMs: number;
  ptsToMs: number;
  reason: "loss-burst" | "offline" | "unconfirmed-gap";
  openedAtMs: number;
  closedAtMs: number | null;
  evidence: string[];
  packetCount: number;
}

/** 丢帧/跳帧控制动作（不是播出帧，是调度证据）。 */
export interface DropRecord {
  atMs: number;
  fromIndex: number;
  toIndex: number;
  skippedIndices: number[];
  reason: "latency-cap" | "buffer-drain" | "recovery-catchup" | "aggressive";
  crossedDownbeat: boolean;
  protectedDownbeats: number[];
}

export interface LinkEvent {
  id: number;
  atMs: number;
  category: EventCategory;
  severity: EventSeverity;
  title: string;
  detail: string;
  seq?: number;
  ptsMs?: number;
  evidence: string[];
}

/** 真正播出的一帧（节目回看的最小画面记录）。 */
export interface RemoteFrameRecord {
  /** 节目时间线槽位序号（仅统计真正在播的槽位，从 0 连续）。 */
  programSlot: number;
  /** 引擎时钟槽位序号（含未上节目期间）。 */
  engineSlot: number;
  outMs: number;
  /** 本槽目标媒体帧序号。 */
  targetIndex: number;
  /** 实际绘制所依据的源帧序号（等待/补帧时为保持的过去帧）。 */
  shownIndex: number;
  /** 实际绘制所用的媒体时间戳（决定画面内容，保证回看逐帧一致）。 */
  renderPtsMs: number;
  disposition: FrameDisposition;
  /** 使用的真实包序号（live 时等于 shownIndex；其余为保持的源帧）。 */
  sourceSeq: number | null;
  gapId: string | null;
  downbeat: boolean;
  /** 本槽是否发生了跨越动作点的跳变（激进丢帧对照会出现）。 */
  jump: boolean;
  beatJump: boolean;
  /** 画面参数哈希（确定性校验用）。 */
  hash: number;
  note: string;
}

/** 真正播出的一个声音块（40ms 单声道 48k）。 */
export interface RemoteAudioRecord {
  programSlot: number;
  engineSlot: number;
  outMs: number;
  ptsMs: number;
  index: number;
  kind: "live" | "plc" | "hold" | "marker-silence";
  sourceIndex: number | null;
  hash: number;
  samples: Float32Array;
}

export interface BufferRange {
  oldestPtsMs: number | null;
  newestPtsMs: number | null;
  /** 包含播放头的连续可播范围。 */
  playableFromIndex: number | null;
  playableToIndex: number | null;
  playableFromPtsMs: number | null;
  playableToPtsMs: number | null;
}

export interface EngineCounts {
  live: number;
  wait: number;
  fill: number;
  marker: number;
  waitSlots: number;
  fillSlots: number;
  markerSlots: number;
  dropActions: number;
  droppedFrames: number;
  beatDrops: number;
  gapsConfirmed: number;
  waitRescued: number;
}

export interface EngineSnapshot {
  sessionRunning: boolean;
  clockMs: number;
  slot: number;
  phase: PlayoutPhase;
  link: LinkState;
  readyToAir: boolean;
  catchupProgress: number;
  bufferVideoFrames: number;
  bufferAudioFrames: number;
  bufferMs: number;
  bufferBytes: number;
  range: BufferRange;
  playheadIndex: number;
  programDelayMs: number;
  avErrorMs: number;
  latencyPeakMs: number;
  avPeakMs: number;
  driftOffsetMs: number;
  rateAdjustPpm: number;
  currentDisposition: FrameDisposition | null;
  currentFrame: RemoteFrameRecord | null;
  counts: EngineCounts;
  offlineEpisode: number;
  events: LinkEvent[];
  programFrameCount: number;
  programAudioCount: number;
  programHash: number;
  traceId: string;
}

/** 脚本化导演动作（确定性场景用）。 */
export interface DirectorAction {
  atMs: number;
  action: "air" | "cut-away";
}

export interface ScenarioResult {
  traceId: string;
  config: RemoteConfig;
  frames: RemoteFrameRecord[];
  audio: RemoteAudioRecord[];
  gaps: MissingGap[];
  drops: DropRecord[];
  events: LinkEvent[];
  hash: number;
  snapshot: EngineSnapshot;
  assertions: ScenarioAssertion[];
}

export interface ScenarioAssertion {
  id: string;
  label: string;
  pass: boolean;
  detail: string;
}
