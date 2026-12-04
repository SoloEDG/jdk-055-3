import {
  AUDIO_BLOCK_SAMPLES,
  DEFAULT_REMOTE_CONFIG,
  SLOT_MS,
  type DropRecord,
  type EngineCounts,
  type EngineSnapshot,
  type FrameDisposition,
  type LinkEvent,
  type LinkState,
  type MissingGap,
  type RemoteAudioRecord,
  type RemoteConfig,
  type RemoteFrameRecord,
  type RemotePacket,
  type RemoteTraceData,
} from "./types";
import { driftOffsetAt } from "./buildTrace";
import { audioHash, concealAudioBlock, renderAudioBlock } from "./audio";
import { hashFrame } from "./rng";

interface ActiveWait {
  index: number;
  startMs: number;
  slots: number;
  kind: "missing" | "align";
}

export class RemoteLinkEngine {
  readonly trace: RemoteTraceData;
  config: RemoteConfig;

  slot = 0;
  clockMs = 0;
  sessionRunning = false;
  phase: EngineSnapshot["phase"] = "priming";
  link: LinkState = "up";
  onAir = false;
  offlineEpisode = 0;

  // 接收缓冲（按媒体序号索引）。
  private video = new Map<number, RemotePacket>();
  private audio = new Map<number, RemotePacket>();
  private arrivalCursor = 0;
  private traceEventCursor = 0;
  private externalEvents: Array<{ atMs: number; state: LinkState; label: string }> = [];
  /** 仅操作员手动离线时暂停到达摄入；轨迹自带的离线窗口已在包序中剔除对应包。 */
  private arrivalsPaused = false;

  // 视频主时钟播放位置。
  private vNext = 0;
  private primeSlot = -1;
  private activeWait: ActiveWait | null = null;
  private gapMode = false;
  private gapFillCount = 0;
  private currentGap: MissingGap | null = null;
  gaps: MissingGap[] = [];
  drops: DropRecord[] = [];
  events: LinkEvent[] = [];
  private eventSeq = 1;

  private lastRealVideoIndex: number | null = null;
  private lastRealVideoPts = 0;
  private lastAudioSamples: Float32Array | null = null;
  private lastAudioIndex: number | null = null;
  private audioConcealRun = 0;

  // 速率自适应（漂移补偿）。
  private rateAcc = 0;
  private smoothExtraRate = 0;
  private extraAdvanceTotal = 0;
  private playoutSlots = 0;

  // 恢复追赶。
  catchupProgress = 0;
  private catchupDrainTotal = 1;
  private catchupDrainDone = 0;
  private settleSlots = 0;
  readyToAir = false;
  private wasReady = false;

  // 输出与节目记录。
  lastFrame: RemoteFrameRecord | null = null;
  lastAudio: RemoteAudioRecord | null = null;
  programFrames: RemoteFrameRecord[] = [];
  programAudio: RemoteAudioRecord[] = [];
  private programSlot = 0;
  private programHashAcc = 0x811c9dc5;
  latencyPeakMs = 0;
  avPeakMs = 0;

  counts: EngineCounts = {
    live: 0,
    wait: 0,
    fill: 0,
    marker: 0,
    waitSlots: 0,
    fillSlots: 0,
    markerSlots: 0,
    dropActions: 0,
    droppedFrames: 0,
    beatDrops: 0,
    gapsConfirmed: 0,
    waitRescued: 0,
  };

  private synthesizeAudio: boolean;

  constructor(trace: RemoteTraceData, config: RemoteConfig = DEFAULT_REMOTE_CONFIG, options?: { synthesizeAudio?: boolean }) {
    this.trace = trace;
    this.config = { ...config };
    this.synthesizeAudio = options?.synthesizeAudio ?? true;
  }

  start() {
    if (this.sessionRunning) return;
    this.sessionRunning = true;
    this.addEvent("admit", "ok", "接入远端机位", `策略 ${this.config.strategy}；最大节目延迟 ${this.config.maxProgramDelayMs}ms；音画误差 ${this.config.avToleranceMs}ms；固定带宽 ${this.config.bandwidthKbps}kbps`, []);
  }

  setConfig(patch: Partial<RemoteConfig>) {
    this.config = { ...this.config, ...patch };
  }

  setOnAir(value: boolean) {
    if (this.onAir === value) return;
    this.onAir = value;
    this.addEvent(
      "policy",
      value ? "ok" : "info",
      value ? "远端机位切入节目（PGM）" : "远端机位退出节目（切走）",
      value ? "此后播出的帧与声音写入节目回看记录" : "远端管线继续在预监运行，不再写入节目记录",
      [],
    );
  }

  /** 操作员手动注入链路状态（模拟按钮）；确定性脚本不调用。 */
  injectLink(state: LinkState, label: string) {
    this.externalEvents.push({ atMs: this.clockMs, state, label });
    this.arrivalsPaused = state === "down";
  }

  private addEvent(
    category: LinkEvent["category"],
    severity: LinkEvent["severity"],
    title: string,
    detail: string,
    evidence: string[] = [],
    extra?: Partial<Pick<LinkEvent, "seq" | "ptsMs">>,
  ): LinkEvent {
    const event: LinkEvent = {
      id: this.eventSeq++,
      atMs: this.clockMs,
      category,
      severity,
      title,
      detail,
      evidence,
      ...extra,
    };
    this.events.push(event);
    if (this.events.length > 120) this.events.splice(0, this.events.length - 120);
    return event;
  }

  private ptsForIndex(index: number): number {
    const packet = this.video.get(index);
    if (packet) return packet.ptsMs;
    return Math.round(index * SLOT_MS + driftOffsetAt(index * SLOT_MS));
  }

  /** wait-align 策略的严格 pts 排期判断：当前槽是否早于该帧的 1:1 排期。 */
  private isAlignHeld(index: number, packet: RemotePacket): boolean {
    if (this.primeSlot < 0) return false;
    const anchorT = this.primeSlot * SLOT_MS;
    const anchorPts = this.trace.packets.find((p) => p.stream === "video" && p.index === 0)?.ptsMs ?? 0;
    const scheduled = anchorT + (packet.ptsMs - anchorPts);
    return this.clockMs < scheduled - 20;
  }

  /** 推进一个 40ms 槽位（确定性：不读取墙钟/随机）。 */
  step() {
    if (!this.sessionRunning || this.phase === "ended") return;
    this.slot += 1;
    this.clockMs = this.slot * SLOT_MS;
    // 到达摄入始终按包序时刻进行（轨迹已编码真实丢包/离线）；
    // 仅手动离线期间暂停，积压包在恢复后随摄入形成恢复突发。
    this.ingestArrivals();
    this.ingestLinkEvents();

    if (this.clockMs >= this.trace.durationMs) {
      this.phase = "ended";
      this.addEvent("policy", "info", "抖动输入段播放结束", `共 ${this.slot} 个槽位`, []);
      return;
    }

    if (this.phase === "priming") {
      if (this.tryPrime()) this.emitSlot();
      return;
    }
    this.emitSlot();
  }

  private ingestArrivals() {
    if (this.arrivalsPaused) return;
    const arrivals = this.trace.arrivals;
    while (this.arrivalCursor < arrivals.length && arrivals[this.arrivalCursor].atMs <= this.clockMs) {
      const arrival = arrivals[this.arrivalCursor++];
      const p = arrival.packet;
      if (p.stream === "video") this.video.set(p.index, p);
      else this.audio.set(p.index, p);
    }
  }

  private ingestLinkEvents() {
    const due = this.trace.linkEvents;
    while (this.traceEventCursor < due.length && due[this.traceEventCursor].atMs <= this.clockMs) {
      const e = due[this.traceEventCursor++];
      this.applyLinkState(e.state, e.label);
    }
    while (this.externalEvents.length > 0 && this.externalEvents[0].atMs <= this.clockMs) {
      const e = this.externalEvents.shift()!;
      this.applyLinkState(e.state, e.label);
    }
  }

  private applyLinkState(state: LinkState, label: string) {
    if (state === this.link) return;
    this.link = state;
    if (state === "down") {
      this.offlineEpisode += 1;
      this.readyToAir = false;
      this.wasReady = false;
      this.addEvent("link", "error", label || "远端链路离线", "接收停止；缓冲耗尽后进入等待/缺失标记，导播应安全切走", ["link-state=down"]);
    } else {
      this.addEvent("link", "ok", label || "远端链路恢复", "新包到达；预监进入追赶，延迟与音画误差回到允许范围前不可切入", ["link-state=up"]);
      if (this.phase === "playing" || this.phase === "waiting" || this.phase === "filling") {
        this.enterCatchup();
      }
    }
  }

  private newestVideoIndex(): number {
    let newest = -1;
    for (const index of this.video.keys()) if (index > newest) newest = index;
    return newest;
  }

  /** 从 newest 向前找连续已到帧段的起点（不跨越缺口）。 */
  private contiguousRunStart(newest: number): number {
    let start = newest;
    while (this.video.has(start - 1)) start -= 1;
    return start;
  }

  private tryPrime(): boolean {
    if (!this.video.has(0)) return false;
    const targetFrames = Math.round(this.config.targetBufferMs / SLOT_MS);
    const newest = this.newestVideoIndex();
    const bufferedAhead = newest - 0;
    if (this.clockMs < 240) return false;
    if (bufferedAhead < targetFrames - 1) return false;
    this.phase = "playing";
    this.primeSlot = this.slot;
    this.vNext = 0;
    this.playoutSlots = 0;
    this.addEvent(
      "policy",
      "ok",
      "预缓冲完成，预监开始播出",
      `已缓存 ${bufferedAhead + 1} 帧（约 ${(bufferedAhead + 1) * SLOT_MS}ms）；初始节目延迟 ${this.clockMs}ms`,
      [`prime-at=${this.clockMs}ms`, `frames=${bufferedAhead + 1}`],
    );
    return true;
  }

  private enterCatchup() {
    this.phase = "catchup";
    this.settleSlots = 0;
    this.catchupProgress = 0;
    const newest = this.newestVideoIndex();
    const runStart = this.contiguousRunStart(Math.max(newest, 0));
    // 恢复点与播放头之间若隔着确认缺口，先记录一次跨缺口跳跃（仅预监，且为真实缺失）。
    if (runStart - this.vNext > 4) {
      this.recordDrop(this.vNext, runStart, "recovery-catchup");
      this.vNext = runStart;
    }
    const surplusFrames = Math.max(0, this.newestVideoIndex() - this.vNext - Math.round(this.config.targetBufferMs / SLOT_MS));
    this.catchupDrainTotal = Math.max(1, surplusFrames);
    this.catchupDrainDone = 0;
    this.addEvent("catchup", "warn", "预监追赶开始", `以 4 倍速排空陈旧缓冲；允许上限 ${this.config.maxProgramDelayMs}ms`, ["preview-only", "no-future-data"]);
  }

  private recordDrop(from: number, to: number, reason: DropRecord["reason"]) {
    if (to <= from) return;
    const skipped: number[] = [];
    for (let i = from; i < to; i++) skipped.push(i);
    const protectedBeats = this.trace.score.downbeatFrames.filter((b) => b >= from && b < to);
    const crossed = protectedBeats.length > 0;
    const record: DropRecord = {
      atMs: this.clockMs,
      fromIndex: from,
      toIndex: to,
      skippedIndices: skipped,
      reason,
      crossedDownbeat: crossed,
      protectedDownbeats: protectedBeats,
    };
    this.drops.push(record);
    this.counts.dropActions += 1;
    this.counts.droppedFrames += skipped.length;
    // 只有激进策略会无保护地越过主唱起拍；均衡策略的硬跳已把落点钳到起拍帧，
    // 恢复追赶跨越的是已确认离线缺口，不计入“起拍跳动作”。
    if (reason === "aggressive" && crossed) {
      this.counts.beatDrops += protectedBeats.length;
    }
  }

  /** 均衡/激进策略在解析前对播放位置做的控制。返回本槽是否发生跳变及起拍跳变。 */
  private policyAdvance(): { jumped: boolean; beatJump: boolean } {
    const strategy = this.config.strategy;
    const i = this.vNext;
    const delay = this.clockMs - i * SLOT_MS;
    const newest = this.newestVideoIndex();
    const bufferAheadMs = Math.max(0, (newest - i) * SLOT_MS);
    let jumped = false;
    let beatJump = false;

    if (this.phase === "catchup") {
      // 追赶：每槽最多前进 4 帧，只在已到达的连续数据上推进。
      const step = 4;
      const runStart = this.contiguousRunStart(newest);
      let target = Math.min(i + step, newest - Math.round(this.config.targetBufferMs / SLOT_MS) + 1);
      target = Math.max(target, runStart);
      if (target > i) {
        const hadGap = !this.video.has(i);
        this.recordDrop(i, target, "recovery-catchup");
        this.vNext = target;
        this.catchupDrainDone += Math.min(step, target - i);
        this.catchupProgress = Math.min(1, this.catchupDrainDone / this.catchupDrainTotal);
        jumped = true;
        if (hadGap) beatJump = false;
      }
      return { jumped, beatJump };
    }

    if (strategy === "aggressive") {
      // 激进对照（朴素“一直丢旧帧”）：延迟或缓冲越过水位就大块丢弃旧帧、
      // 直接追到最新已到帧边缘；完全不做起拍保护，漂移堆积段会成批跳过主唱起拍。
      if (delay > 260 || bufferAheadMs > 120) {
        const target = Math.max(i + 1, newest - 1);
        if (target > i && this.video.has(target)) {
          const beats = this.trace.score.downbeatFrames.filter((b) => b >= i && b < target);
          this.recordDrop(i, target, "aggressive");
          this.vNext = target;
          jumped = true;
          beatJump = beats.length > 0;
          if (beatJump) {
            this.addEvent("drop", "error", "激进丢帧越过主唱起拍", `跳过帧 ${i}→${target}，包含起拍帧 ${beats.join(",")}；主唱起拍动作被跳掉`, [`beat-frames=${beats.join(",")}`, `delay=${Math.round(delay)}ms`]);
          }
        }
      }
      return { jumped, beatJump };
    }

    if (strategy === "wait-align") {
      // 严格等齐策略不在此处做位置控制；排期等待在帧解析阶段处理。
      return { jumped: false, beatJump: false };
    }

    // —— balanced：速率自适应为主，硬上限处做“起拍保护”的少量跳帧 ——
    const targetDelay = Math.max(260, Math.min(420, this.config.maxProgramDelayMs * 0.42));
    const pressure = Math.max(0, (delay - targetDelay) / targetDelay, (bufferAheadMs - this.config.targetBufferMs) / (this.config.targetBufferMs * 2));
    this.smoothExtraRate += Math.max(0, Math.min(0.03, pressure * 0.03));
    this.smoothExtraRate *= 0.9;
    this.rateAcc += this.smoothExtraRate;
    if (this.rateAcc >= 1 && !this.trace.score.downbeatFrames.includes(i)) {
      // 微跳一帧做平滑速率补偿；若当前槽本身是起拍则绝不跳。
      const next = i + 1;
      if (this.video.has(next) && !this.trace.score.downbeatFrames.includes(next)) {
        this.recordDrop(i, next, "buffer-drain");
        this.vNext = next;
        this.rateAcc -= 1;
        this.extraAdvanceTotal += 1;
        jumped = true;
      } else {
        this.rateAcc = 0;
      }
    }

    // 硬延迟上限：必须把节目延迟拉回安全区，但跳点止于起拍帧。
    if (this.clockMs - this.vNext * SLOT_MS > this.config.maxProgramDelayMs - 100) {
      const iNow = this.vNext;
      const needed = Math.ceil((this.clockMs - iNow * SLOT_MS - (this.config.maxProgramDelayMs - 260)) / SLOT_MS);
      let target = iNow + Math.max(1, needed);
      target = Math.min(target, this.newestVideoIndex());
      // 起拍保护：若跳跃区间包含起拍帧，把落点钳到该起拍帧（播出起拍，而不是跳过它）。
      const beatInRange = this.trace.score.downbeatFrames.find((b) => b > iNow && b < target);
      if (beatInRange !== undefined) target = beatInRange;
      if (target > iNow && this.video.has(target)) {
        const protectedBeats = this.trace.score.downbeatFrames.filter((b) => b >= iNow && b < target);
        this.recordDrop(iNow, target, "latency-cap");
        this.vNext = target;
        jumped = true;
        if (protectedBeats.length > 0) {
          this.addEvent("policy", "warn", "延迟触顶 · 起拍保护", `跳帧落点止于主唱起拍帧 ${target}，保留起拍动作`, [`protected-beats=${protectedBeats.join(",")}`]);
        }
      }
    }
    return { jumped, beatJump: false };
  }

  private openGap(index: number, reason: MissingGap["reason"]): MissingGap {
    const gap: MissingGap = {
      id: `gap-${this.counts.gapsConfirmed + 1}`,
      stream: "mux",
      fromIndex: index,
      toIndex: index,
      ptsFromMs: this.ptsForIndex(index),
      ptsToMs: this.ptsForIndex(index),
      reason,
      openedAtMs: this.clockMs,
      closedAtMs: null,
      evidence: ["sequence-gap", "wait-budget-exceeded"],
      packetCount: 0,
    };
    this.gaps.push(gap);
    this.currentGap = gap;
    this.counts.gapsConfirmed += 1;
    this.gapMode = true;
    this.gapFillCount = 0;
    this.addEvent("gap", "error", `确认真实缺失段 ${gap.id}（自帧 ${index}）`, "序号缺口且等待预算超时仍无包；只做过去式补帧并保留缺失标记", gap.evidence, { seq: index, ptsMs: gap.ptsFromMs });
    return gap;
  }

  private closeGap(indexAfter: number) {
    const gap = this.currentGap;
    if (!gap) return;
    gap.toIndex = indexAfter - 1;
    gap.ptsToMs = this.ptsForIndex(gap.toIndex);
    gap.closedAtMs = this.clockMs;
    gap.packetCount = gap.toIndex - gap.fromIndex + 1;
    const traceWindow = this.trace.windows.find((w) => w.startIndex <= gap.fromIndex && w.endIndex >= gap.toIndex);
    if (traceWindow) gap.reason = traceWindow.kind;
    gap.evidence = [
      `seq-gap ${gap.fromIndex}–${gap.toIndex}（${gap.packetCount} 帧）`,
      `wait-budget ${this.config.waitBudgetMs}ms exceeded`,
      "gap closed by later seq arrival",
      traceWindow ? `trace-window: ${traceWindow.id}` : "no matching injection window",
    ];
    this.addEvent(
      "gap",
      gap.reason === "offline" ? "error" : "warn",
      `缺失段闭合 ${gap.id}：帧 ${gap.fromIndex}–${gap.toIndex}（${gap.packetCount}）`,
      `${gap.reason === "offline" ? "对应远端离线窗口" : "对应短丢包段"}；这些帧从未到达，节目中以补帧/缺失标记保留`,
      gap.evidence,
    );
    this.currentGap = null;
    this.gapMode = false;
    this.gapFillCount = 0;
  }

  private emitSlot() {
    this.playoutSlots += 1;
    const T = this.clockMs;
    const policy = this.policyAdvance();
    const i = this.vNext;

    // —— 视频解析（主时钟）——
    const vp = this.video.get(i);
    let disposition: FrameDisposition = "live";
    let shownIndex = i;
    let renderPts = this.ptsForIndex(i);
    let sourceSeq: number | null = i;
    let gapId: string | null = null;
    let note = "";
    let jump = policy.jumped;
    let beatJump = policy.beatJump;

    if (this.phase === "catchup" && !vp) {
      // 恢复追赶中、新包尚未到达：显示恢复/缺失标记，不使用任何未来数据。
      disposition = "marker";
      shownIndex = this.lastRealVideoIndex ?? Math.max(0, i - 1);
      renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
      sourceSeq = this.lastRealVideoIndex;
      gapId = this.currentGap?.id ?? null;
      note = "链路恢复 · 预监追赶缓冲中";
      this.counts.marker += 1;
      this.counts.markerSlots += 1;
    } else if (vp && this.config.strategy === "wait-align" && this.isAlignHeld(i, vp)) {
      // 严格等齐：包已到达，但按漂移 pts 的 1:1 排期本槽还没到点 → 保持上一帧继续等。
      if (!this.activeWait || this.activeWait.index !== i) {
        this.activeWait = { index: i, startMs: T, slots: 0, kind: "align" };
        this.addEvent("wait", "warn", `严格等齐 · 帧 #${i} 排期未到`, "时钟漂移使 pts 排期后移；策略选择继续等待，节目延迟随之抬升", ["align-pts-schedule"]);
      }
      this.activeWait.slots += 1;
      disposition = "wait";
      shownIndex = this.lastRealVideoIndex ?? Math.max(0, i - 1);
      renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
      sourceSeq = this.lastRealVideoIndex;
      note = `严格等齐等待帧 #${i}（漂移补偿缺位，保持上一帧）`;
      this.counts.wait += 1;
      this.counts.waitSlots += 1;
    } else if (vp) {
      // 真实帧到达（可能刚从等待中救回，或等齐结束）。
      if (this.activeWait && this.activeWait.index === i) {
        const waited = T - this.activeWait.startMs;
        if (this.activeWait.kind === "missing") {
          this.counts.waitRescued += 1;
          this.addEvent(
            "wait",
            "ok",
            `等待救回包 #${i}`,
            `等待 ${Math.round(waited)}ms 后到达并按时播出（等待证据闭合）`,
            [`wait-ms=${Math.round(waited)}`, `arrival<=outMs`],
            { seq: i, ptsMs: vp.ptsMs },
          );
        }
        this.activeWait = null;
      }
      if (this.gapMode) this.closeGap(i);
      disposition = "live";
      shownIndex = i;
      renderPts = vp.ptsMs;
      sourceSeq = i;
      this.lastRealVideoIndex = i;
      this.lastRealVideoPts = vp.ptsMs;
      note = `真实帧 #${i}（到达于 ${this.arrivalOf(i, "video")}ms）`;
      this.counts.live += 1;
    } else {
      const waitFrames = Math.max(1, Math.round(this.config.waitBudgetMs / SLOT_MS));
      if (this.currentGap) {
        // 已确认的缺失段：时间轴每槽前进一帧，直接过去式补帧/缺失标记，
        // 不再为缺口内每个序号重复等待（否则一小段丢包会被拉长数倍）。
        gapId = this.currentGap.id;
        this.gapFillCount += 1;
        // 实时刷新进行中缺口的范围，供标记卡/回看跳转展示。
        this.currentGap.toIndex = i;
        this.currentGap.packetCount = i - this.currentGap.fromIndex + 1;
        if (this.gapFillCount <= 6) {
          disposition = "fill";
          shownIndex = this.lastRealVideoIndex ?? Math.max(0, i - 1);
          renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
          sourceSeq = this.lastRealVideoIndex;
          note = `过去式补帧：重复最后真实帧 #${shownIndex}（缺口内 #${i}，仅用过去数据）`;
          this.counts.fill += 1;
          this.counts.fillSlots += 1;
        } else {
          disposition = "marker";
          // 标记卡覆盖在最后真实画面的时间基上；缺失目标序号由 targetIndex/gapId 携带。
          shownIndex = this.lastRealVideoIndex ?? i;
          renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
          sourceSeq = this.lastRealVideoIndex;
          note = `确认缺失标记：帧 #${i} 无数据（缺口 ${this.currentGap.fromIndex}–${this.currentGap.toIndex ?? i}）`;
          this.counts.marker += 1;
          this.counts.markerSlots += 1;
        }
      } else {
        // 新缺口的首帧：先给一个等待预算，迟到救回则走 live；超时才确认缺失。
        if (!this.activeWait || this.activeWait.index !== i) {
          this.activeWait = { index: i, startMs: T, slots: 0, kind: "missing" };
          this.addEvent("wait", "warn", `开始等待迟到/丢失包 #${i}`, `等待预算 ${this.config.waitBudgetMs}ms；播放画面保持最后真实帧`, ["hold-last-frame"], { seq: i, ptsMs: this.ptsForIndex(i) });
        }
        this.activeWait.slots += 1;
        if (this.activeWait.slots <= waitFrames) {
          disposition = "wait";
          shownIndex = this.lastRealVideoIndex ?? Math.max(0, i - 1);
          renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
          sourceSeq = this.lastRealVideoIndex;
          note = `等待包 #${i}（第 ${this.activeWait.slots}/${waitFrames} 槽，保持上一帧）`;
          this.counts.wait += 1;
          this.counts.waitSlots += 1;
        } else {
          const openedGap = this.openGap(i, this.inferGapReason(i));
          gapId = openedGap.id;
          this.gapFillCount = 1;
          disposition = "fill";
          shownIndex = this.lastRealVideoIndex ?? Math.max(0, i - 1);
          renderPts = this.lastRealVideoPts || this.ptsForIndex(shownIndex);
          sourceSeq = this.lastRealVideoIndex;
          note = `等待超时确认缺失 #${i}；过去式补帧重复 #${shownIndex}`;
          this.counts.fill += 1;
          this.counts.fillSlots += 1;
          const waited = T - this.activeWait.startMs;
          this.addEvent("wait", "warn", `等待超时 · 包 #${i} 确认缺失`, `已等 ${Math.round(waited)}ms 未达，缺口逐帧补帧/标记`, [`wait-ms=${Math.round(waited)}`, "deadline-exceeded"], { seq: i });
          this.activeWait = null;
        }
      }
    }

    const downbeat = this.trace.score.downbeatFrames.includes(i) || this.trace.score.downbeatFrames.includes(shownIndex);
    const frame: RemoteFrameRecord = {
      programSlot: this.onAir ? this.programSlot : -1,
      engineSlot: this.slot,
      outMs: T,
      targetIndex: i,
      shownIndex,
      renderPtsMs: Math.round(renderPts),
      disposition,
      sourceSeq,
      gapId,
      downbeat,
      jump,
      beatJump,
      hash: 0,
      note,
    };
    frame.hash = hashFrame(frame);
    this.lastFrame = frame;

    // —— 音频解析（连续时钟，每槽一个块；独立 PLC）——
    const audioRecord = this.emitAudioSlot(T, i, disposition);
    this.lastAudio = audioRecord;

    // —— 指标 ——
    const delayMetric = T - i * SLOT_MS;
    this.latencyPeakMs = Math.max(this.latencyPeakMs, delayMetric);
    const avError = Math.abs(frame.renderPtsMs - audioRecord.ptsMs);
    this.avPeakMs = Math.max(this.avPeakMs, avError);

    // —— 节目记录（仅真正在播期间）——
    if (this.onAir) {
      frame.programSlot = this.programSlot;
      audioRecord.programSlot = this.programSlot;
      this.programSlot += 1;
      this.programFrames.push(frame);
      this.programAudio.push(audioRecord);
      this.programHashAcc = mixHash(this.programHashAcc, frame.hash);
      this.programHashAcc = mixHash(this.programHashAcc, audioRecord.hash);
    }

    // 视频主时钟推进（等待/缺口 traversal 由分支控制）。
    if (disposition === "wait" && this.activeWait && this.activeWait.index === i && this.activeWait.kind === "missing") {
      // 仍在等待同一缺失帧：不推进 vNext。
    } else if (disposition === "wait" && this.activeWait?.kind === "align") {
      // 等齐持有：不推进。
    } else {
      this.vNext = i + 1;
      if (this.activeWait && this.activeWait.index === i) this.activeWait = null;
    }

    // 追赶状态结算与可切入判定。
    this.updateReady(T, avError, delayMetric);
  }

  private arrivalOf(index: number, stream: "video" | "audio"): number | string {
    for (const a of this.trace.arrivals) {
      if (a.packet.stream === stream && a.packet.index === index) return a.atMs;
    }
    return "未到达";
  }

  private inferGapReason(index: number): MissingGap["reason"] {
    const exact = this.trace.windows.find((w) => w.startIndex <= index && w.endIndex >= index);
    if (exact) return exact.kind;
    // 操作员手动离线（无对应轨迹窗口）期间打开的缺口，按离线处理。
    if (this.link === "down") return "offline";
    return "unconfirmed-gap";
  }

  /**
   * 音频与视频共享同一节目时间轴：按本槽目标序号 i 解析。
   * 视频处于等待保持时，音频也重复最后一个过去块（声画一起等齐）；
   * 目标块缺失时只允许用过去样本做 PLC。
   */
  private emitAudioSlot(T: number, targetIndex: number, videoDisposition: FrameDisposition): RemoteAudioRecord {
    const i = targetIndex;
    const ap = this.audio.get(i);
    let kind: RemoteAudioRecord["kind"] = "live";
    let sourceIndex: number | null = i;
    let ptsMs: number;
    let samples: Float32Array;

    if (videoDisposition === "wait") {
      // 视频主时钟暂停等待：声音同步保持最后真实块（过去式重复，带衰减）。
      this.audioConcealRun += 1;
      if (this.lastAudioSamples) {
        samples = this.synthesizeAudio
          ? concealAudioBlock(this.lastAudioSamples, this.audioConcealRun, this.trace.seed + i + 777)
          : new Float32Array(AUDIO_BLOCK_SAMPLES);
        kind = "hold";
      } else {
        samples = new Float32Array(AUDIO_BLOCK_SAMPLES);
        kind = "marker-silence";
      }
      sourceIndex = this.lastAudioIndex;
      ptsMs = this.lastAudioIndex !== null ? this.ptsForIndex(this.lastAudioIndex) : this.ptsForIndex(i);
    } else if (ap) {
      samples = this.synthesizeAudio ? renderAudioBlock(i, this.trace.score) : new Float32Array(AUDIO_BLOCK_SAMPLES);
      kind = "live";
      sourceIndex = i;
      ptsMs = ap.ptsMs;
      this.lastAudioSamples = samples;
      this.lastAudioIndex = i;
      this.audioConcealRun = 0;
    } else {
      this.audioConcealRun += 1;
      if (this.audioConcealRun <= 8 && this.lastAudioSamples) {
        samples = this.synthesizeAudio
          ? concealAudioBlock(this.lastAudioSamples, this.audioConcealRun, this.trace.seed + i)
          : new Float32Array(AUDIO_BLOCK_SAMPLES);
        kind = "plc";
      } else {
        samples = new Float32Array(AUDIO_BLOCK_SAMPLES);
        kind = "marker-silence";
      }
      sourceIndex = this.lastAudioIndex;
      ptsMs = this.lastAudioIndex !== null ? this.ptsForIndex(this.lastAudioIndex) : this.ptsForIndex(i);
    }

    const record: RemoteAudioRecord = {
      programSlot: this.onAir ? this.programSlot : -1,
      engineSlot: this.slot,
      outMs: T,
      ptsMs: Math.round(ptsMs),
      index: i,
      kind,
      sourceIndex,
      hash: audioHash(samples),
      samples,
    };
    return record;
  }

  private updateReady(T: number, avError: number, delay: number) {
    if (this.phase === "catchup") {
      const newest = this.newestVideoIndex();
      const targetFrames = Math.round(this.config.targetBufferMs / SLOT_MS);
      const drainTarget = newest - targetFrames;
      if (this.vNext >= drainTarget - 1 && this.link === "up") {
        this.settleSlots += 1;
      } else {
        this.settleSlots = 0;
      }
      if (this.settleSlots >= 12 && delay <= this.config.maxProgramDelayMs && avError <= this.config.avToleranceMs) {
        this.phase = "playing";
        this.catchupProgress = 1;
        this.readyToAir = true;
        if (!this.wasReady) {
          this.wasReady = true;
          this.addEvent("ready", "ok", "预监已追到允许范围", `节目延迟 ${Math.round(delay)}ms ≤ ${this.config.maxProgramDelayMs}ms；音画误差 ${Math.round(avError)}ms ≤ ${this.config.avToleranceMs}ms；可以重新切入`, ["latency-within-cap", "av-within-tolerance"]);
        }
      } else if (this.settleSlots > 0) {
        this.catchupProgress = Math.min(0.99, 0.8 + this.settleSlots / 20);
      }
      return;
    }
    if (this.phase === "playing" && this.link === "up") {
      const ok = delay <= this.config.maxProgramDelayMs && avError <= this.config.avToleranceMs && this.lastFrame?.disposition === "live";
      // 初始/恢复后的可切入状态：连续 6 槽满足即可。
      if (ok) {
        this.settleSlots += 1;
        if (this.settleSlots >= 6 && !this.readyToAir) {
          this.readyToAir = true;
          this.wasReady = true;
          this.addEvent("ready", "ok", "信号在允许范围内，可切入节目", `延迟 ${Math.round(delay)}ms / 上限 ${this.config.maxProgramDelayMs}ms；音画 ${Math.round(avError)}ms / 容差 ${this.config.avToleranceMs}ms`);
        }
      } else {
        this.settleSlots = 0;
        this.readyToAir = false;
      }
    }
    if (this.link === "down") this.readyToAir = false;
    void T;
  }

  /** 供预监画布/标尺每帧读取的轻量数据。 */
  rulerWindow(windowMs = 12000) {
    const center = this.lastFrame?.targetIndex ?? this.vNext;
    const half = Math.round(windowMs / SLOT_MS / 2);
    // 已确认缺口区间（含正在 traversal 的当前缺口）。
    const gapRanges: Array<[number, number]> = this.gaps
      .filter((g) => g.closedAtMs !== null)
      .map((g) => [g.fromIndex, g.toIndex] as [number, number]);
    if (this.currentGap) gapRanges.push([this.currentGap.fromIndex, Math.max(this.currentGap.toIndex, this.vNext)]);
    const inGap = (index: number) => gapRanges.some(([from, to]) => index >= from && index <= to);
    const marks: Array<{ index: number; state: "arrived" | "missing" | "future" | "playhead" | "downbeat" }> = [];
    for (let i = center - half; i <= center + half; i++) {
      if (i < 0 || i >= this.trace.stats.videoFrames) continue;
      let state: "arrived" | "missing" | "future" | "playhead" | "downbeat";
      if (i === this.vNext || i === this.lastFrame?.targetIndex) state = "playhead";
      else if (inGap(i)) state = "missing";
      else if (this.trace.score.downbeatFrames.includes(i)) state = "downbeat";
      else if (this.video.has(i)) state = "arrived";
      else state = "future"; // 尚未到达的未来包，不是缺失证据
      marks.push({ index: i, state });
    }
    return { center, half, marks, gapRanges, clockMs: this.clockMs };
  }

  snapshot(): EngineSnapshot {
    const newest = this.newestVideoIndex();
    const oldestBuffered = this.video.size > 0 ? Math.min(...this.video.keys()) : null;
    const rangeStart = newest >= 0 ? this.contiguousRunStart(newest) : null;
    const current = this.lastFrame;
    const delay = current ? this.clockMs - current.targetIndex * SLOT_MS : 0;
    const avError = this.lastAudio && current ? Math.abs(current.renderPtsMs - this.lastAudio.ptsMs) : 0;
    const bufferFrames = Math.max(0, newest - this.vNext + 1);
    let bufferBytes = 0;
    for (const [index, packet] of this.video) {
      if (index >= this.vNext) bufferBytes += packet.sizeBytes;
    }
    return {
      sessionRunning: this.sessionRunning,
      clockMs: this.clockMs,
      slot: this.slot,
      phase: this.phase,
      link: this.link,
      readyToAir: this.readyToAir,
      catchupProgress: this.catchupProgress,
      bufferVideoFrames: this.video.size,
      bufferAudioFrames: this.audio.size,
      bufferMs: bufferFrames * SLOT_MS,
      bufferBytes,
      range: {
        oldestPtsMs: oldestBuffered !== null ? this.ptsForIndex(oldestBuffered) : null,
        newestPtsMs: newest >= 0 ? this.ptsForIndex(newest) : null,
        playableFromIndex: rangeStart,
        playableToIndex: newest,
        playableFromPtsMs: rangeStart !== null ? this.ptsForIndex(rangeStart) : null,
        playableToPtsMs: newest >= 0 ? this.ptsForIndex(newest) : null,
      },
      playheadIndex: this.vNext,
      programDelayMs: Math.round(delay),
      avErrorMs: Math.round(avError),
      latencyPeakMs: Math.round(this.latencyPeakMs),
      avPeakMs: Math.round(this.avPeakMs),
      driftOffsetMs: Math.round(driftOffsetAt(this.clockMs)),
      rateAdjustPpm: Math.round(this.smoothExtraRate * 1_000_000),
      currentDisposition: current?.disposition ?? null,
      currentFrame: current,
      counts: { ...this.counts },
      offlineEpisode: this.offlineEpisode,
      events: [...this.events].slice(-60).reverse(),
      programFrameCount: this.programFrames.length,
      programAudioCount: this.programAudio.length,
      programHash: this.programHashAcc >>> 0,
      traceId: this.trace.id,
    };
  }

  /** 最终节目哈希（帧记录哈希 + 声音块哈希的混合）。 */
  programHash(): number {
    return this.programHashAcc >>> 0;
  }
}

function mixHash(acc: number, value: number): number {
  let h = acc ^ (value >>> 0);
  h = Math.imul(h, 0x01000193);
  return h >>> 0;
}
