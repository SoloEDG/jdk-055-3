import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RemoteLinkEngine } from "../model/engine";
import { getRemoteTrace } from "../model/buildTrace";
import { compareStrategies, runDeterminismCheck, type DeterminismCheck, type StrategyMetric } from "../model/headless";
import { DEFAULT_REMOTE_CONFIG, type EngineSnapshot, type RemoteConfig, type RemoteFrameRecord } from "../model/types";
import { RemoteAudioPlayer } from "../lib/remoteAudioPlayer";

interface AirSegment {
  studioStartSec: number;
  studioEndSec: number | null;
  engineStartMs: number;
  engineEndMs: number | null;
}

export function useRemoteLink() {
  const trace = useMemo(() => getRemoteTrace(), []);
  const engineRef = useRef<RemoteLinkEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new RemoteLinkEngine(trace, DEFAULT_REMOTE_CONFIG);
  }

  const [config, setConfigState] = useState<RemoteConfig>({ ...DEFAULT_REMOTE_CONFIG });
  const [snap, setSnap] = useState<EngineSnapshot>(() => engineRef.current!.snapshot());
  const [audioOn, setAudioOn] = useState(false);
  const [autoSafe, setAutoSafe] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<DeterminismCheck | null>(null);
  const [strategies, setStrategies] = useState<StrategyMetric[] | null>(null);

  const audioPlayerRef = useRef<RemoteAudioPlayer | null>(null);
  const audioOnRef = useRef(false);
  audioOnRef.current = audioOn;
  const speedRef = useRef(1);
  speedRef.current = speed;
  const segmentsRef = useRef<AirSegment[]>([]);
  const onAirRef = useRef(false);

  // 固定 40ms 槽位驱动（与 25fps 对齐）；确定性核心不依赖墙钟，
  // 这里的间隔只负责按实时节奏调用 step（可选 2x/4x 快放演示），
  // 无论速度如何，槽位序列与节目结果完全一致。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const engine = engineRef.current;
      if (!engine || !engine.sessionRunning) return;
      const steps = speedRef.current;
      for (let k = 0; k < steps; k++) {
        engine.step();
        // 快放时不向实时音频调度器灌块，避免排队堆积；回看仍保留完整声音。
        if (audioOnRef.current && speedRef.current === 1) {
          audioPlayerRef.current?.push(engine.lastAudio);
        }
      }
      setSnap(engine.snapshot());
    }, 40);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    return () => audioPlayerRef.current?.disable();
  }, []);

  const updateConfig = useCallback(
    (patch: Partial<RemoteConfig>) => {
      setConfigState((prev) => {
        const next = { ...prev, ...patch };
        engineRef.current?.setConfig(next);
        return next;
      });
    },
    [],
  );

  const connect = useCallback(() => {
    const engine = engineRef.current!;
    engine.setConfig(config);
    engine.start();
    setSnap(engine.snapshot());
  }, [config]);

  const restart = useCallback(() => {
    const fresh = new RemoteLinkEngine(trace, config);
    fresh.start();
    engineRef.current = fresh;
    segmentsRef.current = [];
    onAirRef.current = false;
    setCheck(null);
    setStrategies(null);
    setSnap(fresh.snapshot());
  }, [trace, config]);

  const toggleAudio = useCallback(async () => {
    if (audioOnRef.current) {
      audioPlayerRef.current?.disable();
      audioPlayerRef.current = null;
      audioOnRef.current = false;
      setAudioOn(false);
      return;
    }
    const player = new RemoteAudioPlayer();
    await player.enable();
    audioPlayerRef.current = player;
    audioOnRef.current = true;
    setAudioOn(true);
  }, []);

  const injectOffline = useCallback(() => {
    engineRef.current?.injectLink("down", "操作员模拟远端离线");
  }, []);

  const injectOnline = useCallback(() => {
    engineRef.current?.injectLink("up", "操作员模拟远端恢复");
  }, []);

  /** 由导播台的节目机位驱动：只有远端真正在 PGM 上时，帧/声音才写入节目记录。 */
  const setProgramOnAir = useCallback((onAir: boolean, studioTimeSec: number) => {
    const engine = engineRef.current;
    if (!engine) return;
    if (onAir === onAirRef.current) return;
    onAirRef.current = onAir;
    engine.setOnAir(onAir);
    const segments = segmentsRef.current;
    if (onAir) {
      segments.push({ studioStartSec: studioTimeSec, studioEndSec: null, engineStartMs: engine.clockMs, engineEndMs: null });
    } else {
      const open = segments[segments.length - 1];
      if (open && open.studioEndSec === null) {
        open.studioEndSec = studioTimeSec;
        open.engineEndMs = engine.clockMs;
      }
    }
  }, []);

  /** 顶部节目回看拖动时，把导播台时间映射到远端节目记录帧（按播出段线性映射）。 */
  const resolveArchiveFrame = useCallback((studioSec: number): RemoteFrameRecord | null => {
    const engine = engineRef.current;
    if (!engine || engine.programFrames.length === 0) return engine?.lastFrame ?? null;
    const segments = segmentsRef.current;
    let engineMs: number | null = null;
    const seg = segments.find((s) => studioSec >= s.studioStartSec && (s.studioEndSec === null || studioSec <= s.studioEndSec));
    if (seg) {
      const spanStudio = Math.max(0.001, (seg.studioEndSec ?? studioSec) - seg.studioStartSec);
      const spanEngine = Math.max(1, (seg.engineEndMs ?? engine.clockMs) - seg.engineStartMs);
      const ratio = Math.min(1, Math.max(0, (studioSec - seg.studioStartSec) / spanStudio));
      engineMs = seg.engineStartMs + ratio * spanEngine;
    }
    if (engineMs === null) return engine.programFrames[engine.programFrames.length - 1];
    let best = engine.programFrames[0];
    let bestDist = Math.abs(best.outMs - engineMs);
    for (const frame of engine.programFrames) {
      const dist = Math.abs(frame.outMs - engineMs);
      if (dist < bestDist) {
        best = frame;
        bestDist = dist;
      }
      if (frame.outMs > engineMs && dist > bestDist) break;
    }
    return best;
  }, []);

  const runChecks = useCallback(async () => {
    setChecking(true);
    setCheck(null);
    setStrategies(null);
    // 让按钮状态先绘制，再执行确定性重放（CPU 密集但确定性）。
    await new Promise((resolve) => window.setTimeout(resolve, 60));
    try {
      // 校验以推荐的均衡策略跑用户设定的延迟/音画参数；三策略对照始终用默认参数。
      const determinism = runDeterminismCheck(trace, { ...config, strategy: "balanced" });
      const comparison = compareStrategies(trace);
      setCheck(determinism);
      setStrategies(comparison);
    } finally {
      setChecking(false);
    }
  }, [trace, config]);

  return {
    trace,
    engineRef,
    snap,
    config,
    updateConfig,
    connect,
    restart,
    audioOn,
    toggleAudio,
    autoSafe,
    setAutoSafe,
    speed,
    setSpeed,
    injectOffline,
    injectOnline,
    checking,
    check,
    strategies,
    runChecks,
    setProgramOnAir,
    resolveArchiveFrame,
  };
}

export type RemoteLinkController = ReturnType<typeof useRemoteLink>;
