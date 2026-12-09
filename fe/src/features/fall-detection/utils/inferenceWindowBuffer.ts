/**
 * Dedicated rolling buffer for real-time ML fall inference.
 * Maintains a temporal sliding window conforming to the 2.5-second classifier window.
 */

import type { PoseFrame } from '../types/pose-sequence.types';

export interface InferenceBufferOptions {
  windowDurationMs?: number; // Target window duration (default: 2500ms)
  maxRetentionMs?: number;   // Maximum historical buffer retention (default: 6000ms)
  minFramesPerWindow?: number; // Minimum valid frames required (default: 25)
  strideMs?: number;         // Minimum interval between inferences (default: 500ms)
}

export class InferenceWindowBuffer {
  private frames: PoseFrame[] = [];
  private readonly windowDurationMs: number;
  private readonly maxRetentionMs: number;
  private readonly minFramesPerWindow: number;
  private readonly strideMs: number;
  private lastExtractedMs: number = 0;

  constructor(options: InferenceBufferOptions = {}) {
    this.windowDurationMs = options.windowDurationMs ?? 2500;
    this.maxRetentionMs = options.maxRetentionMs ?? 6000;
    this.minFramesPerWindow = options.minFramesPerWindow ?? 25;
    this.strideMs = options.strideMs ?? 500;
  }

  /**
   * Append a single serialized pose frame to the rolling buffer.
   * Automatically evicts frames exceeding the max retention window.
   */
  public pushFrame(frame: PoseFrame): void {
    if (!frame || !Array.isArray(frame.landmarks)) return;
    // Reject frames where no body pose was detected or landmark quality is zero
    if (frame.quality && !frame.quality.poseDetected) return;

    // If gap between consecutive detections exceeds 1000ms, user stepped out or camera restarted.
    // Reset buffer so we don't compute artificial velocity across the gap.
    if (this.frames.length > 0) {
      const prevTimestamp = this.frames[this.frames.length - 1].timestampMs;
      if (frame.timestampMs - prevTimestamp > 1000) {
        this.frames = [];
      }
    }

    this.frames.push(frame);

    // Evict frames older than (latestTimestamp - maxRetentionMs)
    const latestTimestamp = frame.timestampMs;
    const cutoffTimestamp = latestTimestamp - this.maxRetentionMs;

    while (this.frames.length > 0 && this.frames[0].timestampMs < cutoffTimestamp) {
      this.frames.shift();
    }
  }

  /**
   * Check if the buffer has enough chronological data and sufficient stride time has elapsed.
   */
  public isReadyForInference(): boolean {
    if (this.frames.length < this.minFramesPerWindow) {
      return false;
    }

    const latestFrame = this.frames[this.frames.length - 1];
    const oldestFrame = this.frames[0];
    const currentDuration = latestFrame.timestampMs - oldestFrame.timestampMs;

    // Buffer must span at least the required window duration
    if (currentDuration < this.windowDurationMs) {
      return false;
    }

    // Must satisfy the temporal stride since last inference extraction
    if (this.lastExtractedMs > 0 && (latestFrame.timestampMs - this.lastExtractedMs) < this.strideMs) {
      return false;
    }

    return true;
  }

  /**
   * Extract the latest temporal window of frames spanning windowDurationMs.
   * Returns null if criteria are not met.
   */
  public extractWindow(): PoseFrame[] | null {
    if (!this.isReadyForInference()) {
      return null;
    }

    const latestFrame = this.frames[this.frames.length - 1];
    const windowStartMs = latestFrame.timestampMs - this.windowDurationMs;

    // Find all frames falling within [windowStartMs, latestFrame.timestampMs]
    const windowFrames = this.frames.filter((f) => f.timestampMs >= windowStartMs);

    if (windowFrames.length < this.minFramesPerWindow) {
      return null;
    }

    this.lastExtractedMs = latestFrame.timestampMs;

    // Return a shallow copy of frames array
    return [...windowFrames];
  }

  /**
   * Flush buffered frames for uploaded video files when playback ends or finishes a pass.
   * For short or lower-FPS clips (8..24 frames or 600ms..2499ms), linearly interpolates
   * landmarks across the captured timeline to meet the 25-frame inference minimum.
   */
  public flushVideoWindow(minFramesForFlush: number = 8, targetFrames: number = 26): PoseFrame[] | null {
    if (this.frames.length < minFramesForFlush) {
      return null;
    }

    const latestFrame = this.frames[this.frames.length - 1];
    const windowStartMs = latestFrame.timestampMs - this.windowDurationMs;
    const windowFrames = this.frames.filter((f) => f.timestampMs >= windowStartMs);

    if (windowFrames.length >= this.minFramesPerWindow && this.durationMs >= this.windowDurationMs) {
      this.lastExtractedMs = latestFrame.timestampMs;
      return [...windowFrames];
    }

    const source = windowFrames.length >= minFramesForFlush ? windowFrames : this.frames;
    const startTs = source[0].timestampMs;
    const endTs = source[source.length - 1].timestampMs;
    const spanMs = endTs - startTs;
    if (spanMs < 600) {
      return null;
    }

    if (source.length >= this.minFramesPerWindow) {
      this.lastExtractedMs = endTs;
      return [...source];
    }

    // Resample / interpolate to targetFrames across [startTs, endTs]
    const outCount = Math.max(targetFrames, this.minFramesPerWindow);
    const resampled: PoseFrame[] = [];
    for (let i = 0; i < outCount; i++) {
      const ratio = outCount === 1 ? 0 : i / (outCount - 1);
      const tMs = Math.round(startTs + ratio * spanMs);
      const exactPos = ratio * (source.length - 1);
      const idx0 = Math.floor(exactPos);
      const idx1 = Math.min(source.length - 1, idx0 + 1);
      const alpha = exactPos - idx0;

      const f0 = source[idx0];
      const f1 = source[idx1];
      const landmarks = f0.landmarks.map((lm0, k) => {
        const lm1 = f1.landmarks[k] ?? lm0;
        return {
          x: lm0.x + (lm1.x - lm0.x) * alpha,
          y: lm0.y + (lm1.y - lm0.y) * alpha,
          z:
            lm0.z !== undefined && lm1.z !== undefined
              ? lm0.z + (lm1.z - lm0.z) * alpha
              : lm0.z,
          visibility:
            lm0.visibility !== undefined && lm1.visibility !== undefined
              ? lm0.visibility + (lm1.visibility - lm0.visibility) * alpha
              : lm0.visibility,
        };
      });

      resampled.push({
        timestampMs: tMs,
        frameIndex: i,
        landmarks,
        quality: alpha < 0.5 ? f0.quality : f1.quality,
      });
    }

    this.lastExtractedMs = endTs;
    return resampled;
  }

  /**
   * Clear all buffered frames and reset stride tracker.
   */
  public reset(): void {
    this.frames = [];
    this.lastExtractedMs = 0;
  }

  public get frameCount(): number {
    return this.frames.length;
  }

  public get durationMs(): number {
    if (this.frames.length < 2) return 0;
    return this.frames[this.frames.length - 1].timestampMs - this.frames[0].timestampMs;
  }
}
