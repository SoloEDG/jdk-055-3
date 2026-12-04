import type { RemoteFrameRecord } from "../model/types";
import { SLOT_MS } from "../model/types";
import { buildScore } from "../model/score";

const SCORE = buildScore();

export const DISPOSITION_META: Record<
  RemoteFrameRecord["disposition"],
  { label: string; short: string; color: string; bg: string; hint: string }
> = {
  live: { label: "真实帧", short: "LIVE", color: "#87e0b0", bg: "rgba(24,64,48,.82)", hint: "对应序号包已到达并按时播出" },
  wait: { label: "等待中", short: "WAIT", color: "#ffd479", bg: "rgba(74,56,16,.85)", hint: "目标包未到，播放时钟等待，保持上一真实帧" },
  fill: { label: "过去式补帧", short: "FILL", color: "#8fc7ff", bg: "rgba(20,44,74,.85)", hint: "超时未达，仅用已播出的过去帧/声音补全" },
  marker: { label: "确认缺失", short: "MISS", color: "#ff8d98", bg: "rgba(78,22,32,.88)", hint: "序号缺口确认，播出缺失标记（无未来数据）" },
};

export function formatTimecode(ms: number): string {
  const totalFrames = Math.floor(ms / SLOT_MS);
  const ff = totalFrames % 25;
  const totalSeconds = Math.floor(totalFrames / 25);
  const mm = Math.floor(totalSeconds / 60);
  const ss = totalSeconds % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}:${String(ff).padStart(2, "0")}`;
}

function beatPulseAt(ptsMs: number): number {
  let pulse = 0;
  for (const beat of SCORE.downbeatsMs) {
    const dt = ptsMs - beat;
    if (dt >= -60 && dt < 520) pulse = Math.max(pulse, Math.exp(-Math.max(0, dt) / 150));
    if (beat > ptsMs + 520) break;
  }
  return pulse;
}

/** 绘制远端剧场机位画面。所有动画只由帧记录的 renderPtsMs 决定 → 直播与回看像素一致。 */
export function drawRemoteFrame(
  ctx: CanvasRenderingContext2D,
  frame: RemoteFrameRecord | null,
  width: number,
  height: number,
  opts: { overlays?: boolean; dim?: boolean } = {},
) {
  const overlays = opts.overlays ?? true;
  const pts = frame?.renderPtsMs ?? 0;
  const pulse = beatPulseAt(pts);
  const t = pts / 1000;

  ctx.save();
  ctx.fillStyle = "#0b0a18";
  ctx.fillRect(0, 0, width, height);
  ctx.scale(width / 1280, height / 720);

  // —— 远端剧场：LED 背景墙 + 光束 ——
  const bg = ctx.createLinearGradient(0, 0, 0, 720);
  bg.addColorStop(0, "#1a1440");
  bg.addColorStop(0.55, "#2c1b52");
  bg.addColorStop(1, "#120e26");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1280, 720);

  // LED 频谱墙（确定性随时间跳动）。
  for (let i = 0; i < 48; i++) {
    const x = 40 + i * 25.5;
    const h = 60 + Math.abs(Math.sin(t * 2.1 + i * 0.7)) * 150 + pulse * 70 * Math.abs(Math.sin(i * 1.7));
    const hue = i % 3 === 0 ? "#c084fc" : i % 3 === 1 ? "#7dd3fc" : "#f0abfc";
    ctx.fillStyle = hue + "55";
    ctx.fillRect(x, 150 - h, 15, h);
  }
  // 顶光光束。
  for (let i = 0; i < 5; i++) {
    const sx = 180 + i * 230;
    const sway = Math.sin(t * 0.5 + i) * 90;
    const grad = ctx.createLinearGradient(sx, 0, sx + sway, 560);
    grad.addColorStop(0, "rgba(216,180,254,.28)");
    grad.addColorStop(1, "rgba(216,180,254,0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(sx - 14, 0);
    ctx.lineTo(sx + 14, 0);
    ctx.lineTo(sx + sway + 150, 560);
    ctx.lineTo(sx + sway - 150, 560);
    ctx.closePath();
    ctx.fill();
  }

  // 舞台地面。
  const floor = ctx.createLinearGradient(0, 500, 0, 720);
  floor.addColorStop(0, "#241a3d");
  floor.addColorStop(1, "#0c0a18");
  ctx.fillStyle = floor;
  ctx.fillRect(0, 500, 1280, 220);
  ctx.strokeStyle = "rgba(196,181,253,.25)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, 500);
  ctx.lineTo(1280, 500);
  ctx.stroke();

  // —— 乐队：吉他/贝斯两侧 ——
  drawPlayer(ctx, 330, 520, t, 0.21, "#b8caf2", "吉他", false);
  drawPlayer(ctx, 960, 516, t, 0.29, "#ead18f", "贝斯", false);

  // —— 主唱（中心）：起拍时手臂/姿态有明确动作峰值 ——
  const singerX = 640 + Math.sin(t * 0.32) * 10;
  drawSinger(ctx, singerX, 500, t, pulse, frame?.downbeat ?? false);

  // 舞台前沿灯。
  for (let i = 0; i < 16; i++) {
    const x = 60 + i * 78;
    const on = (Math.floor(t * 2 + i) % 4 === 0) || pulse > 0.5;
    ctx.fillStyle = on ? "#f0abfc" : "#3b2f5e";
    ctx.beginPath();
    ctx.arc(x, 690, 7, 0, Math.PI * 2);
    ctx.fill();
  }

  // —— 缺失段：覆盖缺失标记卡 ——
  if (frame?.disposition === "marker") {
    ctx.fillStyle = "rgba(8,6,16,.72)";
    ctx.fillRect(0, 0, 1280, 720);
    drawMissingCard(ctx, frame);
  } else if (frame?.disposition === "wait" || frame?.disposition === "fill") {
    // 保持画面加一层极淡的状态色调，不遮盖内容。
    ctx.fillStyle = frame.disposition === "wait" ? "rgba(255,196,80,.06)" : "rgba(90,160,255,.07)";
    ctx.fillRect(0, 0, 1280, 720);
  }

  if (opts.dim) {
    ctx.fillStyle = "rgba(0,0,0,.35)";
    ctx.fillRect(0, 0, 1280, 720);
  }

  if (overlays && frame) drawOverlays(ctx, frame, pulse);
  ctx.restore();
}

function drawPlayer(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  t: number,
  phase: number,
  color: string,
  label: string,
  singer: boolean,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = "#0a0913";
  ctx.beginPath();
  ctx.ellipse(0, 96, 62, 12, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(0, -46, 19, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#171a2b";
  ctx.fillRect(-21, -26, 42, 72);
  ctx.strokeStyle = color;
  ctx.lineWidth = 11;
  const swing = Math.sin(t * 3.1 + x * 0.01 + phase * 10) * 15;
  ctx.beginPath();
  ctx.moveTo(-17, -10);
  ctx.lineTo(-40, 22 + swing);
  ctx.moveTo(17, -10);
  ctx.lineTo(40, 18 - swing);
  ctx.stroke();
  // 乐器。
  ctx.strokeStyle = "#c9a86a";
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(-30, 18 + swing * 0.4);
  ctx.lineTo(34, -6);
  ctx.stroke();
  ctx.strokeStyle = "#12121a";
  ctx.lineWidth = 13;
  ctx.beginPath();
  ctx.moveTo(-11, 42);
  ctx.lineTo(-18, 96);
  ctx.moveTo(11, 42);
  ctx.lineTo(19, 96);
  ctx.stroke();
  if (!singer) {
    ctx.fillStyle = "rgba(229,226,239,.75)";
    ctx.font = "600 18px 'PingFang SC', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(label, 0, 132);
  }
  ctx.restore();
}

function drawSinger(ctx: CanvasRenderingContext2D, x: number, y: number, t: number, pulse: number, downbeat: boolean) {
  ctx.save();
  ctx.translate(x, y);
  // 起拍光环。
  if (pulse > 0.05) {
    ctx.strokeStyle = `rgba(240,171,252,${0.25 + pulse * 0.55})`;
    ctx.lineWidth = 4 + pulse * 6;
    ctx.beginPath();
    ctx.arc(0, -40, 70 + (1 - pulse) * 60, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = "#0a0913";
  ctx.beginPath();
  ctx.ellipse(0, 100, 70, 14, 0, 0, Math.PI * 2);
  ctx.fill();
  // 腿。
  ctx.strokeStyle = "#12121a";
  ctx.lineWidth = 15;
  ctx.beginPath();
  ctx.moveTo(-12, 44);
  ctx.lineTo(-20, 98);
  ctx.moveTo(12, 44);
  ctx.lineTo(22, 98);
  ctx.stroke();
  // 身体（主唱亮色系）。
  ctx.fillStyle = "#e8b4d8";
  ctx.beginPath();
  ctx.moveTo(-24, -28);
  ctx.lineTo(24, -28);
  ctx.lineTo(20, 48);
  ctx.lineTo(-20, 48);
  ctx.closePath();
  ctx.fill();
  // 头。
  ctx.fillStyle = "#f2c1a4";
  ctx.beginPath();
  ctx.arc(0, -52, 21, 0, Math.PI * 2);
  ctx.fill();
  // 头发。
  ctx.fillStyle = "#241a2e";
  ctx.beginPath();
  ctx.arc(0, -58, 22, Math.PI, Math.PI * 2);
  ctx.fill();
  // 手臂：起拍时大幅上扬（动作峰值），平时随旋律摆动。
  const raise = pulse * (downbeat ? 46 : 30);
  const swing = Math.sin(t * 3.1) * 14;
  ctx.strokeStyle = "#f2c1a4";
  ctx.lineWidth = 12;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(-20, -18);
  ctx.lineTo(-46, 18 - swing - raise);
  ctx.moveTo(20, -18);
  ctx.lineTo(48, 14 + swing - raise * 0.7);
  ctx.stroke();
  // 麦克风 + 支架。
  ctx.strokeStyle = "#cfc8e6";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(40, -30 + swing * 0.2 - raise * 0.5);
  ctx.lineTo(40, 100);
  ctx.stroke();
  ctx.fillStyle = "#d9d4ee";
  ctx.beginPath();
  ctx.arc(40, -36 + swing * 0.2 - raise * 0.5, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(229,226,239,.9)";
  ctx.font = "600 20px 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("主唱", 0, 136);
  if (downbeat && pulse > 0.35) {
    ctx.fillStyle = `rgba(240,171,252,${0.5 + pulse * 0.5})`;
    ctx.font = "700 22px 'PingFang SC', sans-serif";
    ctx.fillText("主唱起拍", 0, -92 - pulse * 10);
  }
  ctx.restore();
}

function drawMissingCard(ctx: CanvasRenderingContext2D, frame: RemoteFrameRecord) {
  ctx.save();
  ctx.translate(640, 330);
  ctx.fillStyle = "rgba(12,8,20,.92)";
  roundRect(ctx, -330, -120, 660, 240, 18);
  ctx.fill();
  ctx.strokeStyle = "#ff8d98";
  ctx.lineWidth = 3;
  roundRect(ctx, -330, -120, 660, 240, 18);
  ctx.stroke();
  // 斜纹。
  ctx.save();
  roundRect(ctx, -330, -120, 660, 240, 18);
  ctx.clip();
  ctx.strokeStyle = "rgba(255,141,152,.16)";
  ctx.lineWidth = 10;
  for (let x = -400; x < 400; x += 34) {
    ctx.beginPath();
    ctx.moveTo(x, 140);
    ctx.lineTo(x + 220, -140);
    ctx.stroke();
  }
  ctx.restore();
  ctx.fillStyle = "#ff8d98";
  ctx.font = "700 46px 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("远端信号缺失", 0, -30);
  ctx.fillStyle = "#e5e2ef";
  ctx.font = "500 24px 'IBM Plex Mono', Consolas, monospace";
  ctx.fillText(`MISSING FRAME #${frame.targetIndex} · ${formatTimecode(frame.outMs)}`, 0, 26);
  ctx.fillStyle = "#a09db4";
  ctx.font = "400 19px 'PingFang SC', sans-serif";
  ctx.fillText(frame.note.length > 46 ? frame.note.slice(0, 46) + "…" : frame.note, 0, 66);
  ctx.restore();
}

function drawOverlays(ctx: CanvasRenderingContext2D, frame: RemoteFrameRecord, pulse: number) {
  const meta = DISPOSITION_META[frame.disposition];
  // 顶部左：源标识。
  ctx.save();
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(10,8,20,.72)";
  roundRect(ctx, 20, 18, 330, 52, 8);
  ctx.fill();
  ctx.fillStyle = "#c4b5fd";
  ctx.font = "700 18px 'IBM Plex Mono', Consolas, monospace";
  ctx.fillText("REMOTE CAM · 远端机位", 34, 42);
  ctx.fillStyle = "#e5e2ef";
  ctx.font = "500 16px 'IBM Plex Mono', Consolas, monospace";
  ctx.fillText(`SEQ ${frame.targetIndex}  TC ${formatTimecode(frame.renderPtsMs)}`, 34, 62);

  // 顶部右：处置徽章。
  const badgeW = 168;
  ctx.fillStyle = meta.bg;
  roundRect(ctx, 1280 - 20 - badgeW, 18, badgeW, 52, 8);
  ctx.fill();
  ctx.strokeStyle = meta.color;
  ctx.lineWidth = 2;
  roundRect(ctx, 1280 - 20 - badgeW, 18, badgeW, 52, 8);
  ctx.stroke();
  ctx.fillStyle = meta.color;
  ctx.font = "700 19px 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(`${meta.label} · ${meta.short}`, 1280 - 20 - badgeW / 2, 51);

  // 起拍 / 跳变角标。
  let chipY = 82;
  if (frame.downbeat) {
    ctx.fillStyle = `rgba(240,171,252,${0.85 + pulse * 0.15})`;
    roundRect(ctx, 1280 - 20 - 150, chipY, 150, 34, 7);
    ctx.fill();
    ctx.fillStyle = "#241033";
    ctx.font = "700 16px 'PingFang SC', sans-serif";
    ctx.fillText("◆ 主唱起拍", 1280 - 20 - 75, chipY + 23);
    chipY += 42;
  }
  if (frame.beatJump) {
    ctx.fillStyle = "rgba(220,38,38,.92)";
    roundRect(ctx, 1280 - 20 - 190, chipY, 190, 36, 7);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = "700 16px 'PingFang SC', sans-serif";
    ctx.fillText("⚠ 起拍动作跳变", 1280 - 20 - 95, chipY + 24);
  }

  // 底部左：证据说明条。
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(10,8,20,.68)";
  const note = frame.note.length > 64 ? frame.note.slice(0, 64) + "…" : frame.note;
  roundRect(ctx, 20, 660, Math.min(760, 40 + note.length * 15), 40, 8);
  ctx.fill();
  ctx.fillStyle = frame.disposition === "live" ? "#cfeee0" : meta.color;
  ctx.font = "500 17px 'PingFang SC', sans-serif";
  ctx.fillText(note, 34, 686);

  // 底部右：槽位/节目信息。
  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(10,8,20,.68)";
  roundRect(ctx, 1010, 660, 250, 40, 8);
  ctx.fill();
  ctx.fillStyle = "#a09db4";
  ctx.font = "500 15px 'IBM Plex Mono', Consolas, monospace";
  ctx.fillText(`slot ${frame.engineSlot} · pgm ${frame.programSlot < 0 ? "—" : frame.programSlot}`, 1246, 686);
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}
