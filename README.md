# 多机位现场导播模拟器

使用 Node.js 22。

```sh
npm ci
npm run dev
```

Docker 启动

```sh
docker compose up --build
```

打开 http://localhost:8055。

## 模拟远端机位（REMOTE CAM · JITTER-01）

在原有 4 路演播室机位之外，新增第 5 路“模拟远端机位”，完整实现一条受抖动/丢包/漂移影响的
IP 机位接入管线：

- **固定输入段**：`src/features/remote/model/buildTrace.ts` 以固定种子生成 140s、25fps 的
  `JITTER-01` 包序（7000 个音视频包），经 2500 kbps 固定带宽 FIFO 整形与确定性抖动曲线
  （10–289ms、30+ 次相邻序号乱序），包含 28.0–28.48s 的 12 帧短丢包段（序号 700–711）
  与 104–116s 的 12s 远端离线窗口，以及缓慢时钟漂移/缓冲堆积。
  导出的 JSON 工件在 `src/features/remote/trace/remote-jitter-trace.json`
  （`npm run trace:dump` 可重新生成）。
- **接入前参数**：面板中可设定最大可接受节目延迟（200–2000ms，默认 800）与最大音画误差
  （20–400ms，默认 120），并选择播放策略。
- **确定性引擎**：`src/features/remote/model/engine.ts` 是无墙钟/无随机的 40ms 槽位引擎。
  每槽产出一帧画面记录与一个 40ms 声音块，证据分为 `live / wait / fill / marker`
  （真实帧 / 等待 / 过去式补帧 / 确认缺失标记），并记录缺口（序号区间+证据）、丢帧动作、
  链路事件与哈希。引擎严格因果：只使用已到达的包与过去数据，绝不用未来帧填过去。
- **权衡策略**：默认 `balanced` 以速率微调吸收漂移、延迟触顶时把跳点钳到主唱起拍帧
  （乐谱在 `model/score.ts`，主唱起拍每 2.4s 一次，12s 主唱进入），验证中峰值延迟 440ms、
  起拍跳变 0；对照 `aggressive` 无保护丢旧帧会跳过起拍（120.28s 等），`wait-align`
  严格等齐使峰值延迟累积到 880ms 越过 800ms 上限。面板内“运行确定性校验 + 三策略对照”
  可在浏览器内重放并展示同一包序两次运行的节目哈希与断言。
- **预监与缓冲**：远端面板含 16:9 预监画面（Canvas 由帧记录的时间戳确定性绘制，
  直播与回看一致）、缓冲占用/目标水位/延迟上限标尺、包到达/缺失/起拍/播放头时间轴、
  连续可播范围（序号与时间码）、延迟/音画误差/漂移指标与证据事件流。
- **离线与恢复**：轨迹内置离线窗口，也可用“模拟远端离线/恢复”按钮注入。远端在 PGM 时
  默认 1.5s 宽限后自动安全切到全景主机（也可手动“安全切走”）；恢复后引擎进入预监追赶，
  延迟与音画误差回到允许范围并连续满足结算条件后才置 `readyToAir`，面板“CUT · 切入远端节目”
  才可用；也可通过摄像机库 CAM 5 + 导播 CUT 的既有流程操作。
- **节目回看**：只有远端真正在 PGM 期间的帧与声音写入节目记录（多段切入自动拼接为连续
  节目时间线）。远端回看面板可逐帧回放实际播出画面与合成声音（48kHz，含 PLC），
  显示处置徽章与缺口跳转；可下载 `remote-program-audio.wav`（真正播出的声音块）与
  `remote-program-manifest.json`（帧/声音指纹、缺口、丢帧、证据事件、确定性哈希与策略对照）。
  顶部原有“节目回看”滑块在回看远端 cue 时也会映射到对应播出帧。
- **确定性保证**：同一包序 + 同一配置 + 同一导演动作必然得到相同节目哈希。
  Node 侧断言套件：

```sh
npm run verify:remote
```

  该脚本用 esbuild 打包 `scripts/verify-remote.ts` 后在 Node 运行：两次完整（含音频合成）
  脚本化播出哈希一致、JSON 工件回放哈希一致、因果零违规、三类证据齐备、缺口区间正确、
  均衡策略守住延迟上限且零起拍跳变、激进对照复现起拍跳变、严格等齐越限、恢复闸门与
  重切成立。

## 目录结构（远端特性）

```
src/features/remote/
  model/   types.ts score.ts rng.ts audio.ts buildTrace.ts engine.ts headless.ts
  lib/     drawRemoteFrame.ts remoteAudioPlayer.ts downloadRemote.ts
  ui/      useRemoteLink.ts RemoteLiveCanvas.tsx BufferRuler.tsx
           RemoteLinkPanel.tsx RemoteReviewPanel.tsx RemoteCheckPanel.tsx
  trace/   remote-jitter-trace.json（生成的固定抖动输入）
scripts/   verify-remote.ts dump-remote-trace.ts debug-aggressive.ts remote-tool.mjs
```
