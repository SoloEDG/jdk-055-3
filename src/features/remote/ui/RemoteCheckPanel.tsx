import type { DeterminismCheck, StrategyMetric } from "../model/headless";
import { toHex } from "../model/rng";

const STRATEGY_LABEL: Record<StrategyMetric["strategy"], string> = {
  balanced: "均衡（推荐）",
  aggressive: "激进丢帧（对照）",
  "wait-align": "严格等齐（对照）",
};

export function RemoteCheckPanel({
  checking,
  check,
  strategies,
  onRun,
}: {
  checking: boolean;
  check: DeterminismCheck | null;
  strategies: StrategyMetric[] | null;
  onRun: () => void;
}) {
  return (
    <section className="remote-checks">
      <h3>
        确定性与策略对照 <span>同一包序重放</span>
      </h3>
      <button className="full" onClick={onRun} disabled={checking}>
        {checking ? "正在重放同一包序…" : "运行确定性校验 + 三策略对照"}
      </button>

      {check && (
        <div className={`determinism-result ${check.match ? "ok" : "bad"}`}>
          <strong>{check.match ? "✓ 两次运行节目完全相同" : "✗ 节目不一致"}</strong>
          <span className="mono">
            hash {toHex(check.hashA)} / {toHex(check.hashB)} · 帧 {check.framesA} · 声音块 {check.audioA}
          </span>
          <ul className="assertion-list">
            {check.resultA.assertions.map((a) => (
              <li key={a.id} className={a.pass ? "pass" : "fail"}>
                <span aria-hidden>{a.pass ? "✓" : "✗"}</span>
                <div>
                  <strong>{a.label}</strong>
                  <small>{a.detail}</small>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {strategies && (
        <div className="strategy-table-wrap">
          <table className="strategy-table">
            <thead>
              <tr>
                <th>策略</th>
                <th>峰值延迟</th>
                <th>等待帧</th>
                <th>补帧</th>
                <th>缺失标记</th>
                <th>起拍跳变</th>
                <th>丢帧</th>
              </tr>
            </thead>
            <tbody>
              {strategies.map((m) => (
                <tr key={m.strategy} className={m.strategy === "balanced" ? "strategy-recommended" : ""}>
                  <td>
                    {STRATEGY_LABEL[m.strategy]}
                    {m.beatJumpTimesMs.length > 0 && (
                      <small className="beat-times">跳变时刻 {m.beatJumpTimesMs.slice(0, 6).map((t) => (t / 1000).toFixed(1) + "s").join("、")}</small>
                    )}
                  </td>
                  <td className={m.peakDelayMs > 800 ? "warn-text" : ""}>{m.peakDelayMs}ms</td>
                  <td>{m.waitFrames}</td>
                  <td>{m.fillFrames}</td>
                  <td>{m.markerFrames}</td>
                  <td className={m.beatJumps > 0 ? "danger-text" : "success-text"}>{m.beatJumps}</td>
                  <td>{m.droppedFrames}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="strategy-note">
            均衡策略以速率微调吸收漂移、延迟触顶时把跳点钳到主唱起拍帧；激进策略无保护丢旧帧，会在起拍处跳动作；严格等齐拒绝补偿，等待累积使峰值延迟越过 800ms 上限。
          </p>
        </div>
      )}
    </section>
  );
}
