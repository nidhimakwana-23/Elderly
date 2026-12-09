import React, { useState, useRef, useCallback, useEffect } from 'react';
import { CameraPreview } from '../components/CameraPreview';
import { PoseOverlay } from '../components/PoseOverlay';
import { PoseStatusPanel } from '../components/PoseStatusPanel';
import { PoseSequencePanel } from '../components/PoseSequencePanel';
import { FallDetectionStatus } from '../components/FallDetectionStatus';
import { FallConfirmationDialog } from '../components/FallConfirmationDialog';
import { useCamera } from '../hooks/useCamera';
import { usePoseLandmarker } from '../hooks/usePoseLandmarker';
import { usePoseSequenceCapture } from '../hooks/usePoseSequenceCapture';
import { useFallDetection } from '../hooks/useFallDetection';
import { useFallConfirmation } from '../hooks/useFallConfirmation';
import { clearCanvas, drawPose } from '../utils/poseDrawing';
import { serializePoseResult } from '../utils/poseSerializer';
import type { PosePresenceStatus, PoseStats } from '../types/pose.types';
import { History } from 'lucide-react';

interface FallDetectionDemoPageProps {
  onNavigateToHistory?: () => void;
}

export const FallDetectionDemoPage: React.FC<FallDetectionDemoPageProps> = ({
  onNavigateToHistory,
}) => {
  const [inputMode, setInputMode] = useState<'camera' | 'video'>('camera');
  const [isMirrored, setIsMirrored] = useState<boolean>(true);
  const [poseStatus, setPoseStatus] = useState<PosePresenceStatus>('idle');
  const [stats, setStats] = useState<PoseStats>({
    fps: 0,
    poseCount: 0,
    lastInferenceTimeMs: 0,
  });
  const [videoResolution, setVideoResolution] = useState<{
    width: number;
    height: number;
  } | null>(null);

  // Video file mode state
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [isVideoPlaying, setIsVideoPlaying] = useState<boolean>(false);
  const [isLooping, setIsLooping] = useState<boolean>(true);
  const [videoCurrentTime, setVideoCurrentTime] = useState<number>(0);
  const [videoDuration, setVideoDuration] = useState<number>(0);
  const [videoError, setVideoError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isLoopActiveRef = useRef<boolean>(false);
  const animationFrameIdRef = useRef<number | null>(null);
  const isProcessingRef = useRef<boolean>(false);
  const lastTimestampMsRef = useRef<number>(0);
  const liveFrameIndexRef = useRef<number>(0);
  const inputModeRef = useRef<'camera' | 'video'>(inputMode);
  inputModeRef.current = inputMode;
  const videoSrcRef = useRef<string | null>(null);
  videoSrcRef.current = videoSrc;
  const lastVideoElementTimeRef = useRef<number>(-1);
  const videoLoopOffsetMsRef = useRef<number>(0);
  const lastVideoPoseTimestampMsRef = useRef<number>(0);

  // Throttled stats tracking
  const frameCountRef = useRef<number>(0);
  const lastFpsTimeRef = useRef<number>(0);
  const lastInferenceDurationRef = useRef<number>(0);

  const {
    cameraStatus,
    cameraError,
    videoRef,
    startCamera,
    stopCamera,
  } = useCamera();

  const {
    modelStatus,
    delegateInUse,
    landmarkerRef,
    initModel,
    close: closeLandmarker,
  } = usePoseLandmarker();

  const {
    captureState,
    bufferStats,
    startCapture,
    stopCapture,
    clearCapture,
    exportSequence,
    ingestInferenceResult,
  } = usePoseSequenceCapture();

  // Real-time ML Fall Detection hook
  const {
    monitoringState,
    stats: inferenceStats,
    engine,
    startMonitoring,
    stopMonitoring,
    resetBuffer,
    ingestPoseFrame,
    flushFinalVideoWindow,
    setMonitoringState,
  } = useFallDetection({
    inputMode,
    onPotentialFallDetected: (score, windowInfo) => {
      triggerConfirmation(score, windowInfo);
    },
  });

  // Confirmation hook
  const {
    isOpen: isConfirmOpen,
    secondsRemaining,
    activeFallScore,
    isSubmitting: isConfirmSubmitting,
    unlockAudio,
    triggerConfirmation,
    handleImOkay,
    handleNeedHelp,
  } = useFallConfirmation({
    onAlertDispatched: () => {
      engine.enterCooldown();
      setMonitoringState('alert_sent');
    },
    onCancelled: () => {
      engine.enterCooldown();
      setMonitoringState('cooldown');
    },
  });

  const ingestPoseFrameRef = useRef(ingestPoseFrame);
  ingestPoseFrameRef.current = ingestPoseFrame;

  // Ref to access ingestInferenceResult without re-binding the inference loop
  const ingestRef = useRef(ingestInferenceResult);
  ingestRef.current = ingestInferenceResult;

  // Stop the frame inference loop
  const stopLoop = useCallback(() => {
    isLoopActiveRef.current = false;
    if (animationFrameIdRef.current !== null) {
      cancelAnimationFrame(animationFrameIdRef.current);
      animationFrameIdRef.current = null;
    }
    isProcessingRef.current = false;

    // Clear canvas
    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext('2d');
      if (ctx) {
        clearCanvas(ctx, canvasRef.current.width, canvasRef.current.height);
      }
    }
  }, []);

  // Frame processing loop
  const runInferenceLoop = useCallback(() => {
    if (!isLoopActiveRef.current) return;

    const video = videoRef.current;
    const canvas = canvasRef.current;
    const landmarker = landmarkerRef.current;

    if (!video || !canvas || !landmarker) {
      animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
      return;
    }

    // In video mode, do not run repeated inference when playback is paused or ended
    if (inputModeRef.current === 'video' && (video.paused || video.ended)) {
      animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
      return;
    }

    // Video must have valid frame data and non-zero dimensions
    if (
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      // In video mode, avoid processing the exact same video frame twice if video hasn't advanced
      if (
        inputModeRef.current === 'video' &&
        Math.abs(video.currentTime - lastVideoElementTimeRef.current) < 0.001
      ) {
        if (isLoopActiveRef.current) {
          animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
        }
        return;
      }

      // Sync canvas dimensions
      if (
        canvas.width !== video.videoWidth ||
        canvas.height !== video.videoHeight
      ) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        setVideoResolution({
          width: video.videoWidth,
          height: video.videoHeight,
        });
      }

      // Avoid overlapping inferences
      if (!isProcessingRef.current) {
        isProcessingRef.current = true;

        const startTime = performance.now();

        // Monotonically increasing timestamp requirement from MediaPipe detectForVideo
        let mpTimestampMs = performance.now();
        if (mpTimestampMs <= lastTimestampMsRef.current) {
          mpTimestampMs = lastTimestampMsRef.current + 1;
        }
        lastTimestampMsRef.current = mpTimestampMs;

        // For PoseFrame kinematics, use actual video timeline in video mode so slow CPU decoding
        // doesn't distort velocities or starve the 2.5s window buffer.
        let poseTimestampMs = mpTimestampMs;
        if (inputModeRef.current === 'video') {
          lastVideoElementTimeRef.current = video.currentTime;
          const candidateVideoTs = videoLoopOffsetMsRef.current + Math.round(video.currentTime * 1000);
          poseTimestampMs =
            candidateVideoTs <= lastVideoPoseTimestampMsRef.current
              ? lastVideoPoseTimestampMsRef.current + 1
              : candidateVideoTs;
          lastVideoPoseTimestampMsRef.current = poseTimestampMs;
        }

        try {
          const result = landmarker.detectForVideo(video, mpTimestampMs);
          const endTime = performance.now();
          lastInferenceDurationRef.current = endTime - startTime;

          // Milestone B: Ingest result into manual sequence capture buffer
          ingestRef.current(result, poseTimestampMs);

          // Milestone D: Ingest into continuous real-time fall detection pipeline
          const frameIndex = liveFrameIndexRef.current++;
          const serialized = serializePoseResult(result, poseTimestampMs, frameIndex);
          // Only ingest valid detected poses — NEVER push empty 0-coordinate dummy frames
          // which cause artificial downward velocity spikes and false fall alerts!
          if (serialized && serialized.quality.poseDetected && serialized.quality.validLandmarkCount >= 11) {
            ingestPoseFrameRef.current(serialized);
          }

          const ctx = canvas.getContext('2d');
          if (ctx) {
            clearCanvas(ctx, canvas.width, canvas.height);

            const hasPose = result.landmarks && result.landmarks.length > 0;
            if (hasPose) {
              drawPose(ctx, result.landmarks[0]);
            }

            // Stats calculation every 400ms to avoid high-frequency React re-renders
            frameCountRef.current++;
            const now = performance.now();
            if (now - lastFpsTimeRef.current >= 400) {
              const elapsedSec = (now - lastFpsTimeRef.current) / 1000;
              const calculatedFps = Math.round(frameCountRef.current / elapsedSec);
              frameCountRef.current = 0;
              lastFpsTimeRef.current = now;

              setStats({
                fps: calculatedFps,
                poseCount: hasPose ? 1 : 0,
                lastInferenceTimeMs: lastInferenceDurationRef.current,
              });

              setPoseStatus(hasPose ? 'pose-detected' : 'looking-for-person');
            }
          }
        } catch (inferErr) {
          console.error('Pose inference error:', inferErr);
        } finally {
          isProcessingRef.current = false;
        }
      }
    }

    if (isLoopActiveRef.current) {
      animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
    }
  }, [videoRef, landmarkerRef]);

  // Master Start handler for Camera mode
  const handleStartCamera = useCallback(async () => {
    unlockAudio();
    setPoseStatus('requesting-camera');

    // 1. Request camera
    const stream = await startCamera();
    if (!stream) {
      setPoseStatus('error');
      return;
    }

    // 2. Initialize MediaPipe model
    setPoseStatus('loading-model');
    const landmarker = await initModel();
    if (!landmarker) {
      setPoseStatus('error');
      return;
    }

    // 3. Start monitoring & inference loop
    startMonitoring();
    isLoopActiveRef.current = true;
    lastFpsTimeRef.current = performance.now();
    frameCountRef.current = 0;
    setPoseStatus('looking-for-person');

    // Wait for video metadata if not yet loaded
    const video = videoRef.current;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      setVideoResolution({
        width: video.videoWidth,
        height: video.videoHeight,
      });
    }

    if (animationFrameIdRef.current !== null) {
      cancelAnimationFrame(animationFrameIdRef.current);
    }
    animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
  }, [startCamera, initModel, startMonitoring, videoRef, runInferenceLoop, unlockAudio]);

  // Master Stop handler for Camera mode
  const handleStopCamera = useCallback(() => {
    stopLoop();
    stopCamera();
    stopCapture();
    stopMonitoring();
    setPoseStatus('idle');
    setStats({
      fps: 0,
      poseCount: 0,
      lastInferenceTimeMs: 0,
    });
    setVideoResolution(null);
  }, [stopLoop, stopCamera, stopCapture, stopMonitoring]);

  // Retry handler for Camera
  const handleRetryCamera = useCallback(async () => {
    handleStopCamera();
    await handleStartCamera();
  }, [handleStopCamera, handleStartCamera]);

  // Start / resume video playback and fall detection loop
  const startVideoDetection = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;

    setPoseStatus('loading-model');
    const landmarker = await initModel();
    if (!landmarker) {
      setPoseStatus('error');
      return;
    }

    startMonitoring();
    isLoopActiveRef.current = true;
    lastFpsTimeRef.current = performance.now();
    frameCountRef.current = 0;
    lastVideoElementTimeRef.current = -1;
    setPoseStatus('looking-for-person');

    try {
      await video.play();
      setIsVideoPlaying(true);
    } catch (err) {
      console.error('Failed to play video file:', err);
      setIsVideoPlaying(false);
      return;
    }

    if (animationFrameIdRef.current !== null) {
      cancelAnimationFrame(animationFrameIdRef.current);
    }
    animationFrameIdRef.current = requestAnimationFrame(runInferenceLoop);
  }, [videoRef, initModel, startMonitoring, runInferenceLoop]);

  // Upload video file handler — auto-loads and begins fall detection immediately
  const handleUploadVideoFile = useCallback((file: File) => {
    unlockAudio();
    if (videoSrcRef.current) {
      URL.revokeObjectURL(videoSrcRef.current);
    }

    const url = URL.createObjectURL(file);
    setVideoFile(file);
    setVideoSrc(url);
    setVideoError(null);
    setIsVideoPlaying(false);
    setVideoCurrentTime(0);
    setIsMirrored(false); // Default to non-mirrored for external videos

    stopLoop();
    resetBuffer();
    lastVideoElementTimeRef.current = -1;
    videoLoopOffsetMsRef.current = 0;
    lastVideoPoseTimestampMsRef.current = 0;

    const video = videoRef.current;
    if (video) {
      video.srcObject = null;
      video.src = url;
      video.load();
      // Auto-start playback & pose detection once video data is ready
      const onCanPlay = () => {
        video.removeEventListener('canplay', onCanPlay);
        void startVideoDetection();
      };
      video.addEventListener('canplay', onCanPlay, { once: true });
    }
  }, [videoRef, stopLoop, resetBuffer, startVideoDetection, unlockAudio]);

  // Play/Pause Video Detection
  const handlePlayPauseVideo = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;

    if (isVideoPlaying) {
      video.pause();
      setIsVideoPlaying(false);
      stopLoop();
    } else {
      unlockAudio();
      await startVideoDetection();
    }
  }, [isVideoPlaying, videoRef, stopLoop, startVideoDetection, unlockAudio]);

  // Restart Video Detection
  const handleRestartVideo = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    videoLoopOffsetMsRef.current = lastVideoPoseTimestampMsRef.current + 1200;
    video.currentTime = 0;
    setVideoCurrentTime(0);
    lastVideoElementTimeRef.current = -1;
    resetBuffer();
  }, [videoRef, resetBuffer]);

  // Seek Video Timeline
  const handleSeekVideo = useCallback((newTime: number) => {
    const video = videoRef.current;
    if (!video) return;
    videoLoopOffsetMsRef.current = lastVideoPoseTimestampMsRef.current + 1200;
    video.currentTime = newTime;
    setVideoCurrentTime(newTime);
    lastVideoElementTimeRef.current = -1;
    resetBuffer();
  }, [videoRef, resetBuffer]);

  // Clear Video File
  const handleClearVideo = useCallback(() => {
    stopLoop();
    stopMonitoring();
    if (isVideoPlaying && videoRef.current) {
      videoRef.current.pause();
    }
    if (videoSrcRef.current) {
      URL.revokeObjectURL(videoSrcRef.current);
    }
    setVideoFile(null);
    setVideoSrc(null);
    setVideoError(null);
    setIsVideoPlaying(false);
    setVideoCurrentTime(0);
    setVideoDuration(0);
    setVideoResolution(null);
    lastVideoElementTimeRef.current = -1;
    videoLoopOffsetMsRef.current = 0;
    lastVideoPoseTimestampMsRef.current = 0;
    resetBuffer();
    setPoseStatus('idle');

    if (videoRef.current) {
      videoRef.current.src = '';
      videoRef.current.srcObject = null;
    }
  }, [stopLoop, stopMonitoring, isVideoPlaying, videoRef, resetBuffer]);

  // Toggle Video Looping
  const handleToggleLoop = useCallback(() => {
    setIsLooping((prev) => !prev);
  }, []);

  // Switch between Live Camera and Video File modes
  const handleSelectInputMode = useCallback((mode: 'camera' | 'video') => {
    if (mode === inputMode) return;

    // Teardown active playback/inference
    stopLoop();
    stopCamera();
    stopMonitoring();
    resetBuffer();

    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }

    setIsVideoPlaying(false);
    setPoseStatus('idle');
    setStats({ fps: 0, poseCount: 0, lastInferenceTimeMs: 0 });

    if (mode === 'video') {
      setIsMirrored(false);
      if (videoSrc && videoRef.current) {
        videoRef.current.src = videoSrc;
        videoRef.current.load();
      }
    } else {
      setIsMirrored(true);
      if (videoRef.current) {
        videoRef.current.src = '';
      }
    }

    setInputMode(mode);
  }, [inputMode, stopLoop, stopCamera, stopMonitoring, resetBuffer, videoRef, videoSrc]);

  // Video element event listeners (timeupdate, loadedmetadata, ended)
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const handleTimeUpdate = () => {
      setVideoCurrentTime(video.currentTime);
    };

    const handleLoadedMetadata = () => {
      setVideoDuration(video.duration || 0);
      setVideoResolution({
        width: video.videoWidth,
        height: video.videoHeight,
      });
    };

    const handleEnded = async () => {
      // Flush and evaluate any remaining frames (crucial for short 1.5s-3s fall videos)
      await flushFinalVideoWindow();

      if (isLooping) {
        // Advance loop offset cleanly so consecutive loops don't collide on timestamps
        videoLoopOffsetMsRef.current = lastVideoPoseTimestampMsRef.current + 1200;
        lastVideoElementTimeRef.current = -1;
        resetBuffer();
        video.currentTime = 0;
        video.play().catch(console.error);
      } else {
        setIsVideoPlaying(false);
        stopLoop();
      }
    };

    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('ended', handleEnded);

    return () => {
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('ended', handleEnded);
    };
  }, [videoRef, isLooping, resetBuffer, stopLoop, flushFinalVideoWindow]);

  // Toggle horizontal mirror
  const handleToggleMirror = useCallback(() => {
    setIsMirrored((prev) => !prev);
  }, []);

  // Cleanup ONLY on component unmount (never on videoSrc change!)
  const cleanupRefs = useRef({
    stopLoop,
    stopCamera,
    closeLandmarker,
    stopMonitoring,
  });
  cleanupRefs.current = {
    stopLoop,
    stopCamera,
    closeLandmarker,
    stopMonitoring,
  };

  useEffect(() => {
    return () => {
      cleanupRefs.current.stopLoop();
      cleanupRefs.current.stopCamera();
      cleanupRefs.current.closeLandmarker();
      cleanupRefs.current.stopMonitoring();
      if (videoSrcRef.current) {
        URL.revokeObjectURL(videoSrcRef.current);
      }
    };
  }, []);

  return (
    <div className="max-w-7xl mx-auto px-4 py-8 space-y-6">
      {/* Fall Confirmation Modal Dialog */}
      <FallConfirmationDialog
        isOpen={isConfirmOpen}
        secondsRemaining={secondsRemaining}
        fallScore={activeFallScore}
        isSubmitting={isConfirmSubmitting}
        onImOkay={handleImOkay}
        onNeedHelp={handleNeedHelp}
      />

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-indigo-700 bg-indigo-50 px-2.5 py-1 rounded-full border border-indigo-200">
              Fall Detection Inference
            </span>
            <span className="text-xs text-gray-500">Live Camera & Video File Benchmark</span>
          </div>
          <h1 className="text-2xl font-bold text-gray-900">
            Fall Detection & Safety Monitoring
          </h1>
          <p className="text-sm text-gray-600 mt-1">
            Real-time ML fall detection evaluates rolling 2.5-second windows of body landmarks against the trained classifier.
            Test directly via live webcam or upload dataset video files (.mp4, .avi, .mov).
          </p>
        </div>

        {onNavigateToHistory && (
          <button
            onClick={onNavigateToHistory}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 rounded-xl font-medium text-sm text-gray-700 hover:bg-gray-50 transition shadow-xs"
          >
            <History className="w-4 h-4 text-indigo-600" />
            <span>Incident History</span>
          </button>
        )}
      </div>

      {/* Main Interactive Stage */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Camera / Video Preview & Canvas Overlay */}
        <div className="lg:col-span-7 space-y-4">
          <CameraPreview
            videoRef={videoRef}
            cameraStatus={cameraStatus}
            cameraError={cameraError}
            isMirrored={isMirrored}
            inputMode={inputMode}
            isVideoLoaded={Boolean(videoFile && videoSrc)}
            videoFileName={videoFile?.name}
            isPlaying={isVideoPlaying}
            isLooping={isLooping}
            currentTime={videoCurrentTime}
            duration={videoDuration}
            onUploadFile={handleUploadVideoFile}
            onPlayPause={handlePlayPauseVideo}
            onRestart={handleRestartVideo}
            onSeek={handleSeekVideo}
            onToggleLoop={handleToggleLoop}
            onClearVideo={handleClearVideo}
            videoError={videoError}
            onVideoError={(msg) => {
              setVideoError(msg);
              setIsVideoPlaying(false);
              stopLoop();
            }}
          >
            <PoseOverlay
              canvasRef={canvasRef}
              videoRef={videoRef}
              isMirrored={isMirrored}
            />
          </CameraPreview>
        </div>

        {/* Right Column: Status, Controls & Fall Monitoring Panels */}
        <div className="lg:col-span-5 space-y-6">
          {/* Milestone D: Real-Time Fall Inference Status Panel */}
          <FallDetectionStatus
            state={monitoringState}
            stats={inferenceStats}
          />

          <PoseStatusPanel
            cameraStatus={cameraStatus}
            modelStatus={modelStatus}
            poseStatus={poseStatus}
            stats={stats}
            isMirrored={isMirrored}
            delegateInUse={delegateInUse}
            videoResolution={videoResolution}
            onStart={handleStartCamera}
            onStop={handleStopCamera}
            onToggleMirror={handleToggleMirror}
            onRetry={handleRetryCamera}
            inputMode={inputMode}
            onSelectInputMode={handleSelectInputMode}
            isVideoLoaded={Boolean(videoFile && videoSrc)}
            isPlaying={isVideoPlaying}
            videoFileName={videoFile?.name}
            onPlayPauseVideo={handlePlayPauseVideo}
            onRestartVideo={handleRestartVideo}
            onTriggerVideoUpload={() => {
              const input = document.getElementById('fall-detection-video-input') as HTMLInputElement | null;
              input?.click();
            }}
          />

          {/* Milestone B: Offline Sequence Export Panel */}
          <PoseSequencePanel
            captureState={captureState}
            bufferStats={bufferStats}
            isCameraReady={inputMode === 'video' ? Boolean(videoFile) : cameraStatus === 'ready'}
            onStartCapture={startCapture}
            onStopCapture={stopCapture}
            onClearCapture={clearCapture}
            onExport={exportSequence}
          />
        </div>
      </div>
    </div>
  );
};
