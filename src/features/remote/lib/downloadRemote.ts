import { encodeWav } from "../model/audio";
import type { RemoteAudioRecord, RemoteFrameRecord, RemoteConfig, MissingGap, DropRecord, LinkEvent } from "../model/types";
import type { DeterminismCheck, StrategyMetric } from "../model/headless";

export function downloadBlob(filename: string, blob: Blob) {
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

export function downloadProgramWav(blocks: RemoteAudioRecord[], name = "remote-program-audio.wav") {
  const pcm = encodeWav(blocks.map((b) => b.samples));
  const blob = new Blob([pcm as BlobPart], { type: "audio/wav" });
  downloadBlob(name, blob);
}

interface ProgramManifestInput {
  traceId: string;
  config: RemoteConfig;
  frames: RemoteFrameRecord[];
  audio: RemoteAudioRecord[];
  gaps: MissingGap[];
  drops: DropRecord[];
  events: LinkEvent[];
  hash: number;
  determinism?: DeterminismCheck | null;
  strategy?: StrategyMetric[] | null;
}

/** 导出节目回看清单：真正播出的帧记录（含证据/哈希/缺失标记）+ 声音块元数据 + 缺口/事件。 */
export function downloadProgramManifest(input: ProgramManifestInput) {
  const manifest = {
    format: "remote-program-manifest/v1",
    traceId: input.traceId,
    config: input.config,
    programHash: (input.hash >>> 0).toString(16).padStart(8, "0"),
    frameCount: input.frames.length,
    audioBlockCount: input.audio.length,
    frames: input.frames.map((f) => ({
      programSlot: f.programSlot,
      engineSlot: f.engineSlot,
      outMs: f.outMs,
      targetIndex: f.targetIndex,
      shownIndex: f.shownIndex,
      renderPtsMs: f.renderPtsMs,
      disposition: f.disposition,
      sourceSeq: f.sourceSeq,
      gapId: f.gapId,
      downbeat: f.downbeat,
      jump: f.jump,
      beatJump: f.beatJump,
      hash: f.hash.toString(16).padStart(8, "0"),
      note: f.note,
    })),
    audio: input.audio.map((a) => ({
      programSlot: a.programSlot,
      outMs: a.outMs,
      ptsMs: a.ptsMs,
      index: a.index,
      kind: a.kind,
      sourceIndex: a.sourceIndex,
      hash: a.hash.toString(16).padStart(8, "0"),
      sampleRate: 48000,
      samplesPerBlock: a.samples.length,
      // 实际声音在配套 WAV 中（remote-program-audio.wav），清单保留每块指纹。
    })),
    gaps: input.gaps,
    dropRecords: input.drops,
    evidenceEvents: input.events.filter((e) => ["wait", "gap", "drop", "link", "catchup", "ready"].includes(e.category)),
    determinism: input.determinism
      ? {
          match: input.determinism.match,
          hashA: input.determinism.hashA.toString(16).padStart(8, "0"),
          hashB: input.determinism.hashB.toString(16).padStart(8, "0"),
          frames: input.determinism.framesA,
          audioBlocks: input.determinism.audioA,
        }
      : null,
    strategyComparison: input.strategy ?? null,
  };
  const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
  downloadBlob("remote-program-manifest.json", blob);
}
