/**
 * Hook for managing real-time ML fall detection inference and temporal confirmation.
 */

import { useState, useRef, useCallback } from 'react';
import { InferenceWindowBuffer } from '../utils/inferenceWindowBuffer';
import { TemporalConfirmationEngine } from '../utils/temporalConfirmationEngine';
import { fallDetectionApi } from '../services/fallDetectionApi';
import type { PoseFrame } from '../types/pose-sequence.types';
import type {
  FallMonitoringState,
  InferenceStats,
} from '../types/fall-detection.types';

interface UseFallDetectionProps {
  inputMode?: 'camera' | 'video';
  onPotentialFallDetected?: (score: number, window: { start_ms: number | null; end_ms: number | null }) => void;
  onStateChange?: (state: FallMonitoringState) => void;
}

export function useFallDetection({
  inputMode = 'camera',
  onPotentialFallDetected,
  onStateChange,
}: UseFallDetectionProps = {}) {
  const [monitoringState, setMonitoringState] = useState<FallMonitoringState>('idle');
  const [stats, setStats] = useState<InferenceStats>({
    inferenceFps: 0,
    lastLatencyMs: 0,
    totalInferences: 0,
    lastScore: 0,
    peakScore: 0,
    lastLabel: null,
    lastError: null,
    isModelReady: true,
    modelVersion: '1.0.0',
  });

  const bufferRef = useRef<InferenceWindowBuffer>(new InferenceWindowBuffer());
  const engineRef = useRef<TemporalConfirmationEngine>(new TemporalConfirmationEngine());
  const isInFlightRef = useRef<boolean>(false);
  const inferenceCountRef = useRef<number>(0);
  const lastInferenceTimeRef = useRef<number>(0);
  const inputModeRef = useRef(inputMode);
  inputModeRef.current = inputMode;

  const updateState = useCallback(
    (newState: FallMonitoringState) => {
      setMonitoringState(newState);
      onStateChange?.(newState);
    },
    [onStateChange]
  );

  const startMonitoring = useCallback(() => {
    bufferRef.current.reset();
    engineRef.current.startMonitoring();
    inferenceCountRef.current = 0;
    lastInferenceTimeRef.current = 0;
    setStats((prev) => ({
      ...prev,
      totalInferences: 0,
      lastScore: 0,
      peakScore: 0,
      lastLabel: null,
      lastError: null,
      inferenceFps: 0,
      lastLatencyMs: 0,
    }));
    updateState('monitoring');
  }, [updateState]);

  const stopMonitoring = useCallback(() => {
    bufferRef.current.reset();
    engineRef.current.stopMonitoring();
    updateState('idle');
  }, [updateState]);

  const resetBuffer = useCallback(() => {
    bufferRef.current.reset();
  }, []);

  const evaluateWindow = useCallback(
    async (windowFrames: PoseFrame[], options?: { forceConfirmCandidate?: boolean }) => {
      const engine = engineRef.current;
      isInFlightRef.current = true;
      const startTime = performance.now();

      try {
        const prediction = await fallDetectionApi.predictWindow(windowFrames);
        const endTime = performance.now();
        const latencyMs = Math.round(endTime - startTime);

        inferenceCountRef.current++;
        const now = performance.now();
        const elapsedSec = lastInferenceTimeRef.current > 0 ? (now - lastInferenceTimeRef.current) / 1000 : 1;
        const currentFps = elapsedSec > 0 ? Math.max(1, Math.round(1 / elapsedSec)) : 0;
        lastInferenceTimeRef.current = now;

        setStats((prev) => ({
          ...prev,
          lastLatencyMs: latencyMs,
          totalInferences: inferenceCountRef.current,
          lastScore: prediction.is_valid ? prediction.fall_score : prev.lastScore,
          peakScore: prediction.is_valid
            ? Math.max(prev.peakScore ?? 0, prediction.fall_score)
            : prev.peakScore,
          lastLabel: prediction.is_valid ? prediction.label : prev.lastLabel,
          lastError: prediction.is_valid ? null : (prediction.reason ?? 'Window validation failed'),
          inferenceFps: currentFps,
          modelVersion: prediction.model_version || prev.modelVersion,
        }));

        // Evaluate prediction through temporal decision engine
        const decision = engine.processPrediction(prediction);

        if (decision.action === 'candidate_detected') {
          if (
            options?.forceConfirmCandidate &&
            inputModeRef.current === 'video' &&
            (prediction.label === 'fall' || prediction.fall_score >= 0.45)
          ) {
            updateState('suspected_fall');
            onPotentialFallDetected?.(prediction.fall_score, prediction.window);
          } else {
            updateState('candidate');
          }
        } else if (decision.action === 'fall_confirmed') {
          updateState('suspected_fall');
          onPotentialFallDetected?.(prediction.fall_score, prediction.window);
        } else if (decision.action === 'reset' || decision.action === 'cooldown_ended') {
          updateState(decision.state);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Inference request failed';
        console.warn('Inference request failed:', err);
        setStats((prev) => ({
          ...prev,
          lastError: message,
        }));
      } finally {
        isInFlightRef.current = false;
      }
    },
    [onPotentialFallDetected, updateState]
  );

  /**
   * Ingest a serialized pose frame from the live video pipeline.
   */
  const ingestPoseFrame = useCallback(
    async (frame: PoseFrame) => {
      const buffer = bufferRef.current;
      const engine = engineRef.current;

      buffer.pushFrame(frame);

      // Don't overlap inference requests or run if monitoring is idle
      if (engine.currentState === 'idle' || isInFlightRef.current) {
        return;
      }

      // Check if temporal window is ready for next stride
      if (!buffer.isReadyForInference()) {
        return;
      }

      const windowFrames = buffer.extractWindow();
      if (!windowFrames) return;

      await evaluateWindow(windowFrames);
    },
    [evaluateWindow]
  );

  /**
   * Flush and evaluate remaining buffered frames when an uploaded video clip finishes a pass.
   */
  const flushFinalVideoWindow = useCallback(async () => {
    const engine = engineRef.current;
    if (engine.currentState === 'idle' || isInFlightRef.current) {
      return;
    }

    // If a video ended while in 'candidate' state after a high-risk window, confirm it
    if (engine.currentState === 'candidate' && engine.lastScore >= 0.45) {
      updateState('suspected_fall');
      onPotentialFallDetected?.(engine.lastScore, { start_ms: null, end_ms: null });
      return;
    }

    const flushed = bufferRef.current.flushVideoWindow();
    if (!flushed) return;

    await evaluateWindow(flushed, { forceConfirmCandidate: true });
  }, [evaluateWindow, onPotentialFallDetected, updateState]);

  return {
    monitoringState,
    stats,
    engine: engineRef.current,
    startMonitoring,
    stopMonitoring,
    resetBuffer,
    ingestPoseFrame,
    flushFinalVideoWindow,
    setMonitoringState: updateState,
  };
}
