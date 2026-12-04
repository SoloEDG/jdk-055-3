// 把确定性抖动轨迹导出为可检查/可回放的 JSON 工件。
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildRemoteTrace } from "../src/features/remote/model/buildTrace";

// 经 esbuild 打包后 import.meta.url 位于 /tmp，项目根以运行目录为准（npm 脚本在包根执行）。
const root = process.cwd();
const traceDir = join(root, "src/features/remote/trace");
const outPath = join(traceDir, "remote-jitter-trace.json");
mkdirSync(traceDir, { recursive: true });
const trace = buildRemoteTrace();
writeFileSync(outPath, JSON.stringify(trace));
console.log(`wrote ${outPath} (${trace.packets.length} packets, ${trace.arrivals.length} arrivals)`);
