import type { RemoteLinkController } from "./useRemoteLink";
import { RemoteLiveCanvas } from "./RemoteLiveCanvas";
import { BufferRuler } from "./BufferRuler";
import { RemoteReviewPanel } from "./RemoteReviewPanel";
import { RemoteCheckPanel } from "./RemoteCheckPanel";
import { formatTimecode } from "../lib/drawRemoteFrame";
import type { LinkEvent } from "../model/types";

const CATEGORY_LABEL: Record<LinkEvent["category"], string> = {
  admit: "接入",
  "arrival-gap": "到达",
  wait: "等待",
  fill: "补帧",
  gap: "缺失",
  drop: "丢帧",
  link: "链路",
  catchup: "追赶",
  policy: "策略",
  ready: "就绪",
};

function statusOf(remote: RemoteLinkController): { text: string; cls: string } {
  const { snap } = remote;
  if (!snap.sessionRunning) return { text: "未接入 · 可先设定参数", cls: "st-idle" };
  if (snap.link === "down") return { text: "远端离线", cls: "st-down" };
  if (snap.phase === "priming") return { text: "建链 · 预缓冲中", cls: "st-warn" };
  if (snap.phase === "catchup") return { text: `恢复 · 预监追赶 ${Math.round(snap.catchupProgress * 100)}%`, cls: "st-warn" };
  if (snap.readyToAir) return { text: "允许范围内 · 可切入", cls: "st-ok" };
  return { text: "连续播出中", cls: "st-live" };
}

export function RemoteLinkPanel({
  remote,
  isOnProgram,
  onCutRemote,
  onSafeCut,
}: {
  remote: RemoteLinkController;
  isOnProgram: boolean;
  onCutRemote: () => void;
  onSafeCut: () => void;
}) {
  const { snap, config, trace } = remote;
  const status = isOnProgram && snap.link === "up" ? { text: "PGM · 远端播出中", cls: "st-ok" } : statusOf(remote);
  const stats = trace.stats;

  return (
    <section className="remote-feature" aria-label="模拟远端机位接入">
      <header className="remote-head">
        <div className="remote-title">
          <span className="eyebrow">REMOTE CAM · IP 机位</span>
          <h2>
            远端机位接入 <span>{trace.label}</span>
          </h2>
          <p>
            数据包按录制时刻产生，经固定带宽整形后到达：含乱序、延迟波动、一小段丢包与 12s 离线；时钟缓慢漂移。核心为确定性槽位引擎，证据区分等待 / 补帧 / 确实缺失，且不使用未来数据。
          </p>
        </div>
        <div className="remote-head-actions">
          {!snap.sessionRunning ? (
            <button className="primary remote-connect" onClick={remote.connect}>
              接入远端机位
            </button>
          ) : (
            <button onClick={remote.restart}>重播同一段包序</button>
          )}
          <button onClick={remote.injectOffline} disabled={!snap.sessionRunning || snap.link === "down"}>
            模拟远端离线
          </button>
          <button onClick={remote.injectOnline} disabled={!snap.sessionRunning || snap.link === "up"}>
            模拟远端恢复
          </button>
        </div>
      </header>

      <div className="remote-grid">
        <div className="remote-preview-col">
          <div className="video-frame remote-video-frame">
            <RemoteLiveCanvas engineRef={remote.engineRef} label="远端机位预监/播出画面" />
            <div className={`remote-status-pill ${status.cls}`}>{status.text}</div>
            {isOnProgram && <div className="onair-flag">PGM · 正在播出</div>}
          </div>
          <BufferRuler engineRef={remote.engineRef} />

          <div className="remote-metric-strip">
            <Metric label="节目延迟" value={`${snap.programDelayMs}`} unit="ms" warn={snap.programDelayMs > config.maxProgramDelayMs} threshold={`上限 ${config.maxProgramDelayMs}`} />
            <Metric label="音画误差" value={`${snap.avErrorMs}`} unit="ms" warn={snap.avErrorMs > config.avToleranceMs} threshold={`容差 ${config.avToleranceMs}`} />
            <Metric label="缓冲占用" value={`${snap.bufferMs}`} unit="ms" threshold={`${(snap.bufferBytes / 1024 / 1024).toFixed(2)} MB`} />
            <Metric label="时钟漂移" value={`${snap.driftOffsetMs}`} unit="ms" threshold={`补偿 ${snap.rateAdjustPpm} ppm`} />
          </div>

          <RemoteReviewPanel engineRef={remote.engineRef} check={remote.check} strategies={remote.strategies} />
        </div>

        <aside className="remote-control-col">
          <div className="remote-card">
            <h3>接入参数 <span>接入前设定</span></h3>
            <label className="slider-field">
              <span>
                最大可接受节目延迟 <output>{config.maxProgramDelayMs} ms</output>
              </span>
              <input
                type="range"
                min={200}
                max={2000}
                step={50}
                value={config.maxProgramDelayMs}
                aria-label="最大可接受节目延迟"
                onChange={(event) => remote.updateConfig({ maxProgramDelayMs: +event.target.value })}
              />
              <small>超过即触发速率补偿/保护性丢帧；恢复追赶的准入条件之一。</small>
            </label>
            <label className="slider-field">
              <span>
                最大音画误差 <output>{config.avToleranceMs} ms</output>
              </span>
              <input
                type="range"
                min={20}
                max={400}
                step={20}
                value={config.avToleranceMs}
                aria-label="最大音画误差"
                onChange={(event) => remote.updateConfig({ avToleranceMs: +event.target.value })}
              />
              <small>25fps 一帧为 40ms；恢复后误差回到容差内才允许重新切入。</small>
            </label>
            <label className="slider-field">
              <span>播放策略</span>
              <select
                aria-label="远端播放策略"
                value={config.strategy}
                onChange={(event) => remote.updateConfig({ strategy: event.target.value as RemoteLinkController["config"]["strategy"] })}
              >
                <option value="balanced">均衡（速率微调 + 起拍保护，推荐）</option>
                <option value="aggressive">激进丢帧（对照：会在起拍跳动作）</option>
                <option value="wait-align">严格等齐（对照：等待累积越延迟上限）</option>
              </select>
            </label>
            <div className="speed-field">
              <span>演示速度</span>
              <div className="segmented speed-segmented" role="group" aria-label="仿真演示速度">
                {[1, 2, 4].map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={remote.speed === value}
                    className={remote.speed === value ? "speed-active" : ""}
                    onClick={() => remote.setSpeed(value)}
                  >
                    {value}×
                  </button>
                ))}
              </div>
              <small>快放只改变实时驱动节奏，槽位序列与节目结果不变；声音监听建议 1×。</small>
            </div>
            <dl className="trace-facts">
              <div><dt>固定带宽</dt><dd>{trace.bandwidthKbps} kbps（实测 {stats.measuredBandwidthKbps}）</dd></div>
              <div><dt>抖动区间</dt><dd>{stats.jitterMinMs}–{stats.jitterMaxMs} ms · p95 {stats.jitterP95Ms}</dd></div>
              <div><dt>乱序（相邻）</dt><dd>{stats.reorderAdjacentInversions} 次</dd></div>
              <div><dt>丢包 / 离线</dt><dd>{stats.lostPackets} 包 / {stats.offlinePackets} 包</dd></div>
              <div><dt>输入段时长</dt><dd>{trace.durationMs / 1000}s · {trace.fps}fps · 种子 {trace.seed}</dd></div>
            </dl>
          </div>

          <div className="remote-card">
            <h3>可播范围与证据计数</h3>
            <div className="playable-range mono">
              {snap.range.playableFromPtsMs !== null ? (
                <>
                  <span>连续可播</span>
                  <strong>
                    #{snap.range.playableFromIndex}–#{snap.range.playableToIndex}
                  </strong>
                  <small>
                    {formatTimecode(snap.range.playableFromPtsMs ?? 0)} → {formatTimecode(snap.range.playableToPtsMs ?? 0)}
                  </small>
                </>
              ) : (
                <span>接入后显示可播范围</span>
              )}
            </div>
            <div className="evidence-counters">
              <Counter label="真实帧" value={snap.counts.live} cls="c-live" />
              <Counter label="等待槽" value={snap.counts.waitSlots} cls="c-wait" />
              <Counter label="补帧槽" value={snap.counts.fillSlots} cls="c-fill" />
              <Counter label="缺失标记" value={snap.counts.markerSlots} cls="c-marker" />
              <Counter label="起拍跳变" value={snap.counts.beatDrops} cls={snap.counts.beatDrops > 0 ? "c-bad" : "c-ok"} />
              <Counter label="确认缺口" value={snap.counts.gapsConfirmed} cls="c-gap" />
            </div>
          </div>

          <div className="remote-card director-actions">
            {isOnProgram ? (
              <button className="take-button danger full" onClick={onSafeCut}>
                安全切走 → 全景主机
              </button>
            ) : (
              <button className="take-button full" onClick={onCutRemote} disabled={!snap.readyToAir}>
                {snap.readyToAir ? "CUT · 切入远端节目" : snap.sessionRunning ? "预监追缓冲 / 等齐允许范围…" : "先接入远端机位"}
              </button>
            )}
            <label className="check">
              <input type="checkbox" checked={remote.autoSafe} onChange={(event) => remote.setAutoSafe(event.target.checked)} />
              远端离线 1.5s 宽限后自动安全切到全景主机
            </label>
            <button className={remote.audioOn ? "primary full" : "full"} onClick={remote.toggleAudio} aria-pressed={remote.audioOn}>
              {remote.audioOn ? "■ 关闭远端声音监听" : "▶ 开启远端声音监听"}
            </button>
            <p className="director-hint">
              也可在上方“摄像机画面”点选 CAM 5 远端机位，再用导播切换台 CUT；离线后由自动策略或本按钮安全切走，恢复时在预监追到允许范围后再切入。
            </p>
          </div>

          <div className="remote-card event-card">
            <h3>证据事件流 <span>等待 / 补帧 / 缺失均带证据</span></h3>
            <ol className="remote-event-log">
              {snap.events.length === 0 && <li className="event-empty">接入后这里记录每一次等待、补帧、缺口确认与链路事件。</li>}
              {snap.events.slice(0, 40).map((event) => (
                <li key={event.id} className={`event-${event.severity}`}>
                  <div className="event-head">
                    <span className={`event-cat cat-${event.category}`}>{CATEGORY_LABEL[event.category]}</span>
                    <span className="mono event-time">{(event.atMs / 1000).toFixed(2)}s</span>
                    <strong>{event.title}</strong>
                  </div>
                  <p>{event.detail}</p>
                  {event.evidence.length > 0 && (
                    <div className="event-evidence">
                      {event.evidence.map((tag) => (
                        <code key={tag}>{tag}</code>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </div>

          <RemoteCheckPanel checking={remote.checking} check={remote.check} strategies={remote.strategies} onRun={remote.runChecks} />
        </aside>
      </div>
    </section>
  );
}

function Metric({ label, value, unit, threshold, warn }: { label: string; value: string; unit: string; threshold?: string; warn?: boolean }) {
  return (
    <div className={`metric-tile ${warn ? "metric-warn" : ""}`}>
      <span className="metric-label">{label}</span>
      <strong className="metric-value mono">
        {value}
        <small>{unit}</small>
      </strong>
      {threshold && <span className="metric-threshold">{threshold}</span>}
    </div>
  );
}

function Counter({ label, value, cls }: { label: string; value: number; cls: string }) {
  return (
    <div className={`counter ${cls}`}>
      <strong className="mono">{value}</strong>
      <span>{label}</span>
    </div>
  );
}
