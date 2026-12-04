// 远端管线确定性与场景断言（由 scripts/remote-tool.mjs 经 esbuild 打包后在 Node 运行）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRemoteTrace } from "../src/features/remote/model/buildTrace";
import { compareStrategies, runDeterminismCheck, runScenario } from "../src/features/remote/model/headless";
import { toHex } from "../src/features/remote/model/rng";

const root = process.cwd();

function line(text: string) {
  console.log(text);
}

function main(): boolean {
  const trace = buildRemoteTrace();
  const s = trace.stats;
  line("=== 远端机位 JITTER-01 确定性验证 ===");
  line(`轨迹 ${trace.id} | ${trace.durationMs / 1000}s | ${trace.fps}fps | 带宽 ${trace.bandwidthKbps}kbps | 种子 ${trace.seed}`);
  line(`包总数 ${s.totalPackets}（交付 ${s.deliveredPackets} / 丢包注入 ${s.lostPackets} / 离线注入 ${s.offlinePackets}）`);
  line(`抖动 min/median/p95/max = ${s.jitterMinMs}/${s.jitterMedianMs}/${s.jitterP95Ms}/${s.jitterMaxMs} ms；相邻乱序 ${s.reorderAdjacentInversions} 次；实测码率 ${s.measuredBandwidthKbps} kbps；漂移末端 ${s.driftEndOffsetMs} ms`);
  line(`窗口：${trace.windows.map((w) => `${w.id}[${w.startIndex}-${w.endIndex}]`).join(" ")}`);

  line("\n--- 1) 同一包序两次脚本化播出（含真实音频合成）---");
  const check = runDeterminismCheck(trace);
  line(`哈希 A=${toHex(check.hashA)} B=${toHex(check.hashB)} match=${check.match}；帧 ${check.framesA}/${check.framesB}；声音块 ${check.audioA}/${check.audioB}`);

  line("\n--- 2) 均衡策略场景断言 ---");
  const result = check.resultA;
  let allPass = check.match;
  for (const a of result.assertions) {
    line(`[${a.pass ? "PASS" : "FAIL"}] ${a.label} :: ${a.detail}`);
    if (!a.pass) allPass = false;
  }
  const c = result.snapshot.counts;
  line(`计数：live=${c.live} wait=${c.wait} fill=${c.fill} marker=${c.marker} | 等待救回=${c.waitRescued} 缺口=${c.gapsConfirmed} 跳帧动作=${c.dropActions} 丢弃帧=${c.droppedFrames} 起拍跳帧=${c.beatDrops}`);
  line(`节目记录：${result.frames.length} 帧 / ${result.audio.length} 声音块；峰值延迟 ${result.snapshot.latencyPeakMs}ms；峰值音画误差 ${result.snapshot.avPeakMs}ms`);
  line(`缺口：${result.gaps.map((g) => `${g.id} ${g.reason} [${g.fromIndex}-${g.toIndex}] ${g.packetCount}包`).join(" | ")}`);

  line("\n--- 3) 三策略同输入对照（节目段内统计）---");
  const metrics = compareStrategies(trace);
  line("strategy      frames peakDelay maxAv wait fill marker beatJump drops dropped");
  for (const m of metrics) {
    line(
      `${m.strategy.padEnd(12)} ${String(m.programFrames).padStart(6)} ${String(m.peakDelayMs).padStart(8)} ${String(m.maxAvErrorMs).padStart(6)} ${String(m.waitFrames).padStart(4)} ${String(m.fillFrames).padStart(4)} ${String(m.markerFrames).padStart(6)} ${String(m.beatJumps).padStart(8)} ${String(m.dropActions).padStart(6)} ${String(m.droppedFrames).padStart(8)} hash=${toHex(m.hash)}`,
    );
    if (m.beatJumpTimesMs.length > 0) {
      line(`  └ ${m.strategy} 起拍跳变时刻(ms): ${m.beatJumpTimesMs.slice(0, 12).join(", ")}${m.beatJumpTimesMs.length > 12 ? " …" : ""}`);
    }
  }
  const balanced = metrics.find((m) => m.strategy === "balanced")!;
  const aggressive = metrics.find((m) => m.strategy === "aggressive")!;
  const waitAlign = metrics.find((m) => m.strategy === "wait-align")!;
  if (balanced.beatJumps !== 0) {
    line(`[FAIL] 均衡策略出现起拍跳变 ${balanced.beatJumps}`);
    allPass = false;
  } else line("[PASS] 均衡策略零起拍跳变");
  if (aggressive.beatJumps < 1) {
    line("[FAIL] 激进对照未复现起拍跳动作（场景区分度不足）");
    allPass = false;
  } else line(`[PASS] 激进对照复现起拍跳动作 ${aggressive.beatJumps} 帧（时刻见上）`);
  if (balanced.peakDelayMs > 840) {
    line(`[FAIL] 均衡峰值延迟 ${balanced.peakDelayMs} 超过 800ms 上限+槽粒度`);
    allPass = false;
  } else line(`[PASS] 均衡峰值延迟 ${balanced.peakDelayMs}ms ≤ 840ms`);
  if (waitAlign.peakDelayMs <= 800) {
    line(`[WARN] wait-align 峰值延迟 ${waitAlign.peakDelayMs} 未越过 800ms 上限（漂移代价不够明显）`);
  } else line(`[PASS] 严格等齐峰值延迟 ${waitAlign.peakDelayMs}ms 越过 800ms 上限（长时间等齐的代价）`);

  line("\n--- 4) 提交的 JSON 抖动输入回放一致性 ---");
  const jsonPath = join(root, "src/features/remote/trace/remote-jitter-trace.json");
  try {
    const jsonTrace = JSON.parse(readFileSync(jsonPath, "utf8")) as typeof trace;
    const tsLight = runScenario(trace, { synthesizeAudio: false, director: "scripted" });
    const jsonLight = runScenario(jsonTrace, { synthesizeAudio: false, director: "scripted" });
    const jsonMatch = tsLight.hash === jsonLight.hash && tsLight.frames.length === jsonLight.frames.length;
    line(`JSON 包序回放哈希 ${toHex(jsonLight.hash)} vs TS 构建 ${toHex(tsLight.hash)} → ${jsonMatch ? "MATCH" : "MISMATCH"}`);
    if (!jsonMatch) allPass = false;
  } catch (err) {
    line(`[WARN] 未找到/无法读取 JSON 轨迹工件（先运行 npm run trace:dump）：${(err as Error).message}`);
  }

  line("\n--- 5) 关键证据事件时间线（节选）---");
  const interesting = result.events.filter((e) =>
    ["wait", "gap", "drop", "link", "catchup", "ready", "admit"].includes(e.category),
  );
  for (const e of interesting.slice(0, 46)) {
    line(`T=${String(e.atMs).padStart(6)}ms [${e.category.padEnd(9)} ${e.severity.padEnd(5)}] ${e.title} — ${e.detail}`);
  }

  line(`\n=== 结论：${allPass ? "全部关键断言通过" : "存在失败断言"} ===`);
  return allPass;
}

const ok = main();
process.exitCode = ok ? 0 : 1;
