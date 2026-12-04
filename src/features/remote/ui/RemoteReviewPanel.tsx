import { useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type { RemoteLinkEngine } from "../model/engine";
import { SLOT_MS } from "../model/types";
import type { DeterminismCheck, StrategyMetric } from "../model/headless";
import { formatTimecode } from "../lib/drawRemoteFrame";
import { ProgramAudioPlayer } from "../lib/remoteAudioPlayer";
import { downloadProgramManifest, downloadProgramWav } from "../lib/downloadRemote";
import { RemoteFrameCanvas } from "./RemoteLiveCanvas";

export function RemoteReviewPanel({
  engineRef,
  check,
  strategies,
}: {
  engineRef: MutableRefObject<RemoteLinkEngine | null>;
  check: DeterminismCheck | null;
  strategies: StrategyMetric[] | null;
}) {
  const [seekMs, setSeekMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [length, setLength] = useState(0);
  const playerRef = useRef<ProgramAudioPlayer | null>(null);
  const rafRef = useRef(0);
  const builtCountRef = useRef(-1);

  const engine = engineRef.current;
  const frames = engine?.programFrames ?? [];
  const durationMs = Math.max(0, frames.length * SLOT_MS);
  const index = Math.max(0, Math.min(frames.length - 1, Math.round(seekMs / SLOT_MS)));
  const frame = frames[index] ?? null;

  // 记录增长时刷新时长。
  useEffect(() => {
    const timer = window.setInterval(() => setLength(engineRef.current?.programFrames.length ?? 0), 250);
    return () => window.clearInterval(timer);
  }, [engineRef]);
  useEffect(() => setLength(frames.length), [frames.length]);

  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      playerRef.current?.dispose();
    };
  }, []);

  const ensurePlayer = () => {
    const e = engineRef.current;
    if (!e) return null;
    if (!playerRef.current) playerRef.current = new ProgramAudioPlayer();
    if (builtCountRef.current !== e.programAudio.length) {
      playerRef.current.build(e.programAudio);
      builtCountRef.current = e.programAudio.length;
    }
    return playerRef.current;
  };

  const tick = () => {
    const player = playerRef.current;
    if (player && player.playing) {
      const ms = player.currentOffset() * 1000;
      setSeekMs(Math.min(durationMs, ms));
      if (ms >= durationMs - 20) {
        setPlaying(false);
        setSeekMs(durationMs);
        return;
      }
    }
    rafRef.current = requestAnimationFrame(tick);
  };

  const togglePlay = () => {
    const player = ensurePlayer();
    if (!player || frames.length === 0) return;
    if (playing) {
      const ms = player.pause() * 1000;
      setSeekMs(ms);
      setPlaying(false);
      cancelAnimationFrame(rafRef.current);
    } else {
      if (seekMs >= durationMs - 40) setSeekMs(0);
      player.play(seekMs / 1000);
      setPlaying(true);
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(tick);
    }
  };

  const onSeek = (value: number) => {
    setSeekMs(value);
    const player = playerRef.current;
    if (player && playing) player.seek(value / 1000);
  };

  const jumpToGap = (gapId: string) => {
    const e = engineRef.current;
    if (!e) return;
    const first = e.programFrames.find((f) => f.gapId === gapId);
    if (first) {
      const ms = first.programSlot * SLOT_MS;
      setSeekMs(ms);
      if (playing) playerRef.current?.seek(ms / 1000);
    }
  };

  const gaps = useMemo(() => engine?.gaps ?? [], [engine, length]);
  const markerFrames = frames.filter((f) => f.disposition === "marker" || f.gapId).length;

  const exportJson = () => {
    const e = engineRef.current;
    if (!e) return;
    downloadProgramManifest({
      traceId: e.trace.id,
      config: e.config,
      frames: e.programFrames,
      audio: e.programAudio,
      gaps: e.gaps,
      drops: e.drops,
      events: e.events,
      hash: e.programHash(),
      determinism: check,
      strategy: strategies,
    });
  };

  return (
    <section className="remote-review">
      <h3>
        远端节目回看 <span>真正播出的帧与声音 · 缺失标记保留</span>
      </h3>
      <div className="remote-review-stage">
        <RemoteFrameCanvas frame={frame} />
        {frames.length === 0 && <div className="review-empty">切入节目后，这里逐帧回放实际播出内容（含等待/补帧/缺失标记）</div>}
        {frame && (
          <div className={`review-badge disposition-${frame.disposition}`}>
            {frame.disposition === "live" ? "真实播出" : frame.disposition === "wait" ? "等待保持" : frame.disposition === "fill" ? "过去式补帧" : "缺失标记"}
            {frame.gapId ? ` · ${frame.gapId}` : ""}
            {frame.beatJump ? " · 起拍跳变" : ""}
          </div>
        )}
      </div>
      <input
        aria-label="远端节目回看时刻"
        type="range"
        min={0}
        max={Math.max(SLOT_MS, durationMs)}
        step={SLOT_MS}
        value={Math.min(seekMs, Math.max(SLOT_MS, durationMs))}
        onChange={(event) => onSeek(+event.target.value)}
      />
      <div className="actions remote-review-actions">
        <button onClick={togglePlay} disabled={frames.length === 0}>
          {playing ? "暂停声音/画面" : "回放播出声音"}
        </button>
        <button
          onClick={() => {
            setSeekMs(0);
            if (playing) playerRef.current?.seek(0);
          }}
          disabled={frames.length === 0}
        >
          回到开头
        </button>
        <span className="mono">
          {formatTimecode(seekMs)} / {formatTimecode(durationMs)}
        </span>
        <button onClick={() => downloadProgramWav(engineRef.current?.programAudio ?? [])} disabled={frames.length === 0}>
          下载播出声音 WAV
        </button>
        <button onClick={exportJson} disabled={frames.length === 0}>
          下载节目记录 JSON
        </button>
      </div>
      <div className="review-summary mono">
        节目帧 {frames.length} · 声音块 {engine?.programAudio.length ?? 0} · 带缺失标记帧 {markerFrames} · 节目哈希{" "}
        {(engine?.programHash() ?? 0).toString(16).padStart(8, "0")}
      </div>
      {gaps.length > 0 && (
        <div className="gap-jumps">
          {gaps.map((gap) => (
            <button key={gap.id} className={`gap-chip gap-${gap.reason}`} onClick={() => jumpToGap(gap.id)}>
              {gap.reason === "offline" ? "离线缺口" : "丢包缺口"} {gap.fromIndex}–{gap.toIndex}（{gap.packetCount}）
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
