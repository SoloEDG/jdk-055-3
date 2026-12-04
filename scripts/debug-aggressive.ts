// 临时调试：打印 aggressive 策略在 50–100s 的跳帧记录与起拍跳变帧。
import { buildRemoteTrace } from "../src/features/remote/model/buildTrace";
import { runScenario } from "../src/features/remote/model/headless";

const trace = buildRemoteTrace();
const result = runScenario(trace, { synthesizeAudio: false, director: "scripted", configOverrides: { strategy: "aggressive" } });

console.log("beatJump frames:");
for (const f of result.frames) {
  if (f.beatJump) console.log(`  T=${f.outMs} target=${f.targetIndex} shown=${f.shownIndex} disp=${f.disposition} hash=${f.hash.toString(16)}`);
}
console.log("\ndrops 50s-100s:");
for (const d of result.drops) {
  if (d.atMs >= 48000 && d.atMs <= 100000) {
    console.log(
      `  T=${d.atMs} ${d.fromIndex}->${d.toIndex} skip=${d.skippedIndices.length} reason=${d.reason} crossedBeat=${d.crossedDownbeat} beats=[${d.protectedDownbeats.join(",")}]`,
    );
  }
}
console.log("\nall drops count", result.drops.length, "program frames", result.frames.length);
