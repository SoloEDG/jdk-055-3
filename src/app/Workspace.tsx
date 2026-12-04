import { useEffect, useRef, useState } from "react";
import { cameras, CameraBank, CameraCanvas } from "../features/cameras";
import { GraphicsPanel, GraphicOverlay } from "../features/graphics";
import { AudioPanel, useAudioMonitor } from "../features/audio";
import { SwitcherPanel } from "../features/switcher";
import { ReviewPanel } from "../features/review";
import {
  RemoteLinkPanel,
  RemoteLiveCanvas,
  RemoteFrameCanvas,
  useRemoteLink,
} from "../features/remote";
import { timecode } from "../shared/time";
import { useStudio } from "./useStudio";

export function Workspace() {
  const studio = useStudio();
  const remote = useRemoteLink();
  const [monitor, setMonitor] = useState(false);
  useAudioMonitor(studio.output.mixer, studio.outputTime, monitor && studio.running);

  const previewCamera = cameras.find((camera) => camera.id === studio.preview)!;
  const programCamera = cameras.find((camera) => camera.id === studio.output.camera)!;
  const liveProgramIsRemote = studio.program.camera === "remote";
  const reviewRemoteFrame =
    studio.review && studio.output.camera === "remote" ? remote.resolveArchiveFrame(studio.outputTime) : null;

  // 远端管线是否在节目上，决定节目记录写入与播出段映射。
  useEffect(() => {
    remote.setProgramOnAir(liveProgramIsRemote, studio.time);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveProgramIsRemote, studio.time]);

  // 远端离线且远端在 PGM：1.5s 宽限（保留等待/补帧/缺失证据）后自动安全切到全景主机。
  const cutToRef = useRef(studio.cutTo);
  cutToRef.current = studio.cutTo;
  const linkState = remote.snap.link;
  const offlineEpisode = remote.snap.offlineEpisode;
  useEffect(() => {
    if (!remote.autoSafe || linkState !== "down" || !liveProgramIsRemote || studio.review) return;
    const timer = window.setTimeout(() => {
      cutToRef.current("wide", "远端离线 · 自动安全切至全景主机");
    }, 1500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkState, offlineEpisode, remote.autoSafe, liveProgramIsRemote, studio.review]);

  const handleCutRemote = () => studio.cutTo("remote", "导播切入远端机位");
  const handleSafeCut = () => studio.cutTo("wide", "导播手动安全切出远端 → 全景主机");

  return (
    <div className="studio-app">
      <header>
        <div>
          <span className="eyebrow">ON AIR / STUDIO</span>
          <h1>
            现场导播 <span>冬日音乐会 · 远端机位 JITTER-01</span>
          </h1>
        </div>
        <span className="time-display mono">{timecode(studio.time)}</span>
      </header>
      <main>
        <div className="monitor-grid">
          <section className="monitor preview-monitor">
            <h2>
              <span>PVW · 预监</span>
              {previewCamera.name}
            </h2>
            <div className="video-frame">
              {studio.preview === "remote" ? (
                <RemoteLiveCanvas engineRef={remote.engineRef} label="远端预监画面" />
              ) : (
                <CameraCanvas camera={previewCamera} time={studio.time} label="预监画面" />
              )}
              <GraphicOverlay graphic={studio.graphic} />
            </div>
          </section>
          <section className="monitor program-monitor">
            <h2>
              <span>{studio.review ? "REVIEW · 回看" : "PGM · 直播"}</span>
              {programCamera.name}
            </h2>
            <div className="video-frame">
              {studio.review && studio.output.camera === "remote" ? (
                <RemoteFrameCanvas frame={reviewRemoteFrame} label="远端节目回看画面" />
              ) : !studio.review && liveProgramIsRemote ? (
                <RemoteLiveCanvas engineRef={remote.engineRef} label="远端节目画面" />
              ) : (
                <CameraCanvas camera={programCamera} time={studio.outputTime} label="节目画面" />
              )}
              <GraphicOverlay graphic={studio.output.graphic} />
            </div>
          </section>
        </div>

        <RemoteLinkPanel
          remote={remote}
          isOnProgram={liveProgramIsRemote && !studio.review}
          onCutRemote={handleCutRemote}
          onSafeCut={handleSafeCut}
        />

        <div className="studio-lower">
          <div>
            <CameraBank
              time={studio.time}
              preview={studio.preview}
              program={studio.program.camera}
              select={studio.setPreview}
              remoteThumb={<RemoteLiveCanvas engineRef={remote.engineRef} label="远端机位缩略画面" />}
            />
            <SwitcherPanel
              time={studio.time}
              running={studio.running}
              toggle={studio.toggle}
              take={studio.take}
              canTake={!studio.review}
            />
            <ReviewPanel
              cues={studio.cues}
              duration={studio.time}
              time={studio.outputTime}
              review={studio.review}
              seek={studio.seek}
              live={studio.live}
            />
          </div>
          <aside>
            <GraphicsPanel
              graphic={studio.graphic}
              update={studio.setGraphic}
              onAir={studio.program.graphic.enabled}
              toggle={studio.toggleGraphic}
            />
            <AudioPanel
              mixer={studio.program.mixer}
              update={studio.setMixer}
              time={studio.time}
              monitor={monitor}
              setMonitor={setMonitor}
            />
          </aside>
        </div>
      </main>
    </div>
  );
}
