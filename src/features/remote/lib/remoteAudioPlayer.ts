import { AUDIO_SAMPLE_RATE, type RemoteAudioRecord } from "../model/types";

/** 直播远端声音监听：把引擎逐槽产出的 40ms 块按固定间隔排队到 AudioContext。 */
export class RemoteAudioPlayer {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private nextStart = 0;
  active = false;

  async enable(): Promise<void> {
    if (this.context) {
      await this.context.resume();
      this.active = true;
      return;
    }
    const Ctor: typeof AudioContext =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.context = new Ctor();
    this.master = this.context.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(this.context.destination);
    this.nextStart = this.context.currentTime + 0.08;
    this.active = true;
    await this.context.resume();
  }

  disable(): void {
    this.active = false;
    void this.context?.close();
    this.context = null;
    this.master = null;
  }

  push(record: RemoteAudioRecord | null): void {
    if (!this.context || !this.master || !this.active || !record) return;
    const ctx = this.context;
    const buffer = ctx.createBuffer(1, record.samples.length, AUDIO_SAMPLE_RATE);
    buffer.getChannelData(0).set(record.samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = record.kind === "marker-silence" ? 0 : 1;
    source.connect(gain);
    gain.connect(this.master);
    let start = this.nextStart;
    // 后台节流导致落后时重新对齐，避免一次性排队一堆块。
    if (start < ctx.currentTime - 0.05) start = ctx.currentTime + 0.02;
    source.start(start);
    this.nextStart = start + record.samples.length / AUDIO_SAMPLE_RATE;
  }
}

/** 节目回看播放器：把真正播出的声音块拼成一个 AudioBuffer，支持播放/暂停/拖动。 */
export class ProgramAudioPlayer {
  private context: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private gain: GainNode | null = null;
  private buffer: AudioBuffer | null = null;
  private offset = 0;
  private startedAt = 0;
  playing = false;

  private ensureContext(): AudioContext {
    if (!this.context) {
      const Ctor: typeof AudioContext =
        window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.context = new Ctor();
      this.gain = this.context.createGain();
      this.gain.gain.value = 0.9;
      this.gain.connect(this.context.destination);
    }
    return this.context;
  }

  build(blocks: RemoteAudioRecord[]): number {
    const ctx = this.ensureContext();
    const total = blocks.reduce((sum, b) => sum + b.samples.length, 0);
    this.buffer = ctx.createBuffer(1, Math.max(1, total), AUDIO_SAMPLE_RATE);
    const channel = this.buffer.getChannelData(0);
    let offset = 0;
    for (const block of blocks) {
      channel.set(block.samples, offset);
      offset += block.samples.length;
    }
    this.offset = 0;
    this.playing = false;
    this.stopSource();
    return this.buffer.duration;
  }

  play(fromOffset?: number): void {
    const ctx = this.ensureContext();
    if (!this.buffer || !this.gain) return;
    void ctx.resume();
    this.stopSource();
    if (fromOffset !== undefined) this.offset = Math.max(0, Math.min(fromOffset, this.buffer.duration - 0.01));
    const source = ctx.createBufferSource();
    source.buffer = this.buffer;
    source.connect(this.gain);
    source.start(0, this.offset);
    this.source = source;
    this.startedAt = ctx.currentTime;
    this.playing = true;
    source.onended = () => {
      if (this.source === source) {
        this.playing = false;
        this.offset = this.buffer?.duration ?? 0;
      }
    };
  }

  pause(): number {
    if (this.playing && this.context) {
      this.offset += this.context.currentTime - this.startedAt;
      this.offset = Math.min(this.offset, this.buffer?.duration ?? this.offset);
    }
    this.stopSource();
    this.playing = false;
    return this.offset;
  }

  seek(seconds: number): void {
    const wasPlaying = this.playing;
    this.stopSource();
    this.playing = false;
    this.offset = Math.max(0, Math.min(seconds, this.buffer?.duration ?? 0));
    if (wasPlaying) this.play(this.offset);
  }

  currentOffset(): number {
    if (this.playing && this.context) {
      return this.offset + (this.context.currentTime - this.startedAt);
    }
    return this.offset;
  }

  dispose(): void {
    this.stopSource();
    void this.context?.close();
    this.context = null;
    this.buffer = null;
    this.playing = false;
  }

  private stopSource(): void {
    if (this.source) {
      this.source.onended = null;
      try {
        this.source.stop();
      } catch {
        // 已停止
      }
      this.source.disconnect();
      this.source = null;
    }
  }
}
