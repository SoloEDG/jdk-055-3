import { useEffect, useRef } from "react";
import type { MutableRefObject } from "react";
import type { RemoteLinkEngine } from "../model/engine";
import { drawRemoteFrame } from "../lib/drawRemoteFrame";

/** 直接读取引擎最新帧记录并以 rAF 绘制的远端画面（直播/预监/缩略图共用）。 */
export function RemoteLiveCanvas({
  engineRef,
  label = "远端机位画面",
  className,
}: {
  engineRef: MutableRefObject<RemoteLinkEngine | null>;
  label?: string;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    if (!context) return;
    let raf = 0;
    const render = () => {
      const engine = engineRef.current;
      drawRemoteFrame(context, engine?.lastFrame ?? null, canvas.width, canvas.height);
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [engineRef]);

  return <canvas ref={canvasRef} className={className} aria-label={label} />;
}

/** 回看归档画布：按外部给定的帧记录绘制（由父组件以 rAF/状态驱动）。 */
export function RemoteFrameCanvas({ frame, label = "远端回看画面" }: { frame: Parameters<typeof drawRemoteFrame>[1]; label?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    if (context) drawRemoteFrame(context, frame, canvas.width, canvas.height);
  }, [frame]);
  return <canvas ref={canvasRef} aria-label={label} />;
}
