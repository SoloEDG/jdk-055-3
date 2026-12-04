import { useEffect, useRef } from "react";
import type { MutableRefObject } from "react";
import type { RemoteLinkEngine } from "../model/engine";

const W = 1200;
const H = 132;

/** 预监缓冲标尺：到达包 / 缺失缺口 / 主唱起拍 / 播放头，以及缓冲占用与可播范围。 */
export function BufferRuler({ engineRef }: { engineRef: MutableRefObject<RemoteLinkEngine | null> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let frame = 0;
    let metrics = { bufferMs: 0, targetMs: 300, capMs: 800, from: null as number | null, to: null as number | null };

    const render = () => {
      const engine = engineRef.current;
      frame += 1;
      if (engine && frame % 10 === 0) {
        const snap = engine.snapshot();
        metrics = {
          bufferMs: snap.bufferMs,
          targetMs: engine.config.targetBufferMs,
          capMs: engine.config.maxProgramDelayMs,
          from: snap.range.playableFromIndex,
          to: snap.range.playableToIndex,
        };
      }
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = "#10101e";
      ctx.fillRect(0, 0, W, H);

      if (engine) {
        const window = engine.rulerWindow(12000);
        const { center, half, marks } = window;
        const xOf = (index: number) => 24 + ((index - (center - half)) / (half * 2)) * (W - 48);

        // 时间轴基线。
        ctx.strokeStyle = "#363447";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(24, 52);
        ctx.lineTo(W - 24, 52);
        ctx.stroke();

        // 可播连续范围绿色括号。
        if (metrics.from !== null && metrics.to !== null) {
          const x1 = Math.max(24, Math.min(W - 24, xOf(metrics.from)));
          const x2 = Math.max(24, Math.min(W - 24, xOf(metrics.to)));
          ctx.strokeStyle = "rgba(135,224,176,.8)";
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(x1, 70);
          ctx.lineTo(x1, 78);
          ctx.lineTo(x2, 78);
          ctx.lineTo(x2, 70);
          ctx.stroke();
        }

        for (const mark of marks) {
          const x = xOf(mark.index);
          if (mark.state === "arrived") {
            ctx.fillStyle = "rgba(167,160,220,.5)";
            ctx.fillRect(x - 1, 40, 2, 24);
          } else if (mark.state === "future") {
            ctx.fillStyle = "rgba(160,157,180,.22)";
            ctx.fillRect(x - 0.5, 46, 1, 12);
          } else if (mark.state === "missing") {
            ctx.fillStyle = "#ff6b7a";
            ctx.fillRect(x - 1.5, 30, 3, 44);
          } else if (mark.state === "downbeat") {
            ctx.fillStyle = "#f0abfc";
            ctx.beginPath();
            ctx.moveTo(x, 26);
            ctx.lineTo(x + 5, 34);
            ctx.lineTo(x, 42);
            ctx.lineTo(x - 5, 34);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = "rgba(240,171,252,.55)";
            ctx.fillRect(x - 1, 42, 2, 22);
          }
        }

        // 播放头。
        const headX = xOf(center);
        ctx.strokeStyle = "#87e0b0";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(headX, 18);
        ctx.lineTo(headX, 66);
        ctx.stroke();
        ctx.fillStyle = "#87e0b0";
        ctx.beginPath();
        ctx.moveTo(headX - 7, 18);
        ctx.lineTo(headX + 7, 18);
        ctx.lineTo(headX, 28);
        ctx.closePath();
        ctx.fill();

        // 两端时间标签。
        ctx.fillStyle = "#a09db4";
        ctx.font = "12px 'IBM Plex Mono', Consolas, monospace";
        ctx.textAlign = "left";
        ctx.fillText(`-${(half * 40) / 1000}s`, 24, 14);
        ctx.textAlign = "right";
        ctx.fillText(`+${(half * 40) / 1000}s`, W - 24, 14);

        // —— 缓冲占用条 ——
        const barY = 96;
        const barW = W - 200;
        ctx.textAlign = "left";
        ctx.fillStyle = "#a09db4";
        ctx.font = "12px 'PingFang SC', sans-serif";
        ctx.fillText("缓冲占用", 24, barY + 12);
        ctx.fillStyle = "#22213a";
        roundBar(ctx, 110, barY, barW, 16, 8);
        ctx.fill();
        const ratio = Math.min(1, metrics.bufferMs / metrics.capMs);
        if (ratio > 0) {
          const grad = ctx.createLinearGradient(110, 0, 110 + barW, 0);
          grad.addColorStop(0, "#6d5fc4");
          grad.addColorStop(0.7, "#afa5f0");
          grad.addColorStop(1, "#ffd479");
          ctx.fillStyle = grad;
          roundBar(ctx, 110, barY, Math.max(8, barW * ratio), 16, 8);
          ctx.fill();
        }
        // 目标水位与延迟上限刻度。
        const targetX = 110 + barW * Math.min(1, metrics.targetMs / metrics.capMs);
        ctx.strokeStyle = "#87e0b0";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(targetX, barY - 4);
        ctx.lineTo(targetX, barY + 20);
        ctx.stroke();
        ctx.fillStyle = "#87e0b0";
        ctx.font = "11px 'IBM Plex Mono', Consolas, monospace";
        ctx.textAlign = "center";
        ctx.fillText(`目标 ${metrics.targetMs}ms`, targetX, barY + 34);
        const capX = 110 + barW;
        ctx.strokeStyle = "#ff8d98";
        ctx.beginPath();
        ctx.moveTo(capX, barY - 4);
        ctx.lineTo(capX, barY + 20);
        ctx.stroke();
        ctx.fillStyle = "#ff8d98";
        ctx.fillText(`上限 ${metrics.capMs}ms`, capX - 40, barY + 34);
        ctx.textAlign = "left";
        ctx.fillStyle = "#e5e2ef";
        ctx.font = "12px 'IBM Plex Mono', Consolas, monospace";
        ctx.fillText(`${Math.round(metrics.bufferMs)}ms`, 110 + barW + 12, barY + 13);
      } else {
        ctx.fillStyle = "#a09db4";
        ctx.font = "14px 'PingFang SC', sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("接入后显示缓冲标尺", W / 2, 60);
      }
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [engineRef]);

  return (
    <div className="buffer-ruler">
      <canvas ref={canvasRef} aria-label="缓冲占用与可播范围标尺" />
      <div className="ruler-legend">
        <span><i className="dot dot-arrived" />已到达包</span>
        <span><i className="dot dot-future" />未到达未来包</span>
        <span><i className="dot dot-missing" />确认缺失序号</span>
        <span><i className="dot dot-beat" />主唱起拍</span>
        <span><i className="dot dot-head" />播放头</span>
        <span><i className="bracket" />连续可播范围</span>
      </div>
    </div>
  );
}

function roundBar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}
