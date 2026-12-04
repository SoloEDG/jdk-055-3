// 用项目内已安装的 esbuild（vite 依赖）打包 TS 验证/导出入口并在 Node 运行。
// 用法：node scripts/remote-tool.mjs verify | dump
import { build } from "esbuild";
import { pathToFileURL } from "node:url";

const mode = process.argv[2] === "dump" ? "dump" : process.argv[2] === "debug" ? "debug" : "verify";
const entry =
  mode === "dump" ? "scripts/dump-remote-trace.ts" : mode === "debug" ? "scripts/debug-aggressive.ts" : "scripts/verify-remote.ts";
const outfile = `/tmp/remote-${mode}-bundle.mjs`;

await build({
  entryPoints: [entry],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node18",
  outfile,
  logLevel: "warning",
});
await import(pathToFileURL(outfile).href);
