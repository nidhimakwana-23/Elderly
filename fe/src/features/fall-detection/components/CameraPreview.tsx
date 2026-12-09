import React, { useRef } from 'react';
import {
  Camera,
  CameraOff,
  AlertCircle,
  Upload,
  Play,
  Pause,
  RotateCcw,
  Repeat,
  FileVideo,
  X,
} from 'lucide-react';
import type { CameraStatus, CameraError } from '../types/pose.types';

function formatVideoTime(seconds: number): string {
  if (!seconds || isNaN(seconds)) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export interface CameraPreviewProps {
  videoRef: React.RefObject<HTMLVideoElement>;
  cameraStatus: CameraStatus;
  cameraError: CameraError | null;
  isMirrored?: boolean;
  onVideoReady?: () => void;
  children?: React.ReactNode;
  // Video file mode props
  inputMode?: 'camera' | 'video';
  isVideoLoaded?: boolean;
  videoFileName?: string | null;
  isPlaying?: boolean;
  isLooping?: boolean;
  currentTime?: number;
  duration?: number;
  onUploadFile?: (file: File) => void;
  onPlayPause?: () => void;
  onRestart?: () => void;
  onSeek?: (time: number) => void;
  onToggleLoop?: () => void;
  onClearVideo?: () => void;
  videoError?: string | null;
  onVideoError?: (message: string) => void;
}

export const CameraPreview: React.FC<CameraPreviewProps> = ({
  videoRef,
  cameraStatus,
  cameraError,
  isMirrored = true,
  onVideoReady,
  children,
  inputMode = 'camera',
  isVideoLoaded = false,
  videoFileName = null,
  isPlaying = false,
  isLooping = false,
  currentTime = 0,
  duration = 0,
  onUploadFile,
  onPlayPause,
  onRestart,
  onSeek,
  onToggleLoop,
  onClearVideo,
  videoError = null,
  onVideoError,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isVideoMode = inputMode === 'video';
  const isStreaming = isVideoMode ? isVideoLoaded : cameraStatus === 'ready';

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && onUploadFile) {
      onUploadFile(file);
    }
    // Reset input so same file can be reselected if needed
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file && onUploadFile) {
      onUploadFile(file);
    }
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
  };

  return (
    <div
      className="relative w-full aspect-video bg-gray-950 rounded-2xl overflow-hidden shadow-xl border border-gray-800 flex items-center justify-center group"
      onDrop={isVideoMode && !isVideoLoaded ? handleDrop : undefined}
      onDragOver={isVideoMode && !isVideoLoaded ? handleDragOver : undefined}
    >
      {/* Hidden file input for video upload */}
      <input
        id="fall-detection-video-input"
        ref={fileInputRef}
        type="file"
        accept="video/mp4,video/webm,video/ogg,video/quicktime,video/x-matroska,.mp4,.avi,.mov,.webm,.mkv"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Video Element */}
      <video
        ref={videoRef}
        autoPlay={!isVideoMode}
        playsInline
        muted
        onLoadedMetadata={onVideoReady}
        onError={() => {
          if (isVideoMode && isVideoLoaded && onVideoError) {
            onVideoError(
              'This video format/codec cannot be decoded by your browser. Please convert it to standard MP4 (H.264) or WebM.',
            );
          }
        }}
        className={`w-full h-full object-contain transition-transform duration-200 ${
          isStreaming && !videoError ? 'block' : 'hidden'
        } ${isMirrored ? 'scale-x-[-1]' : ''}`}
      />

      {/* Video Codec / Playback Error Overlay */}
      {isVideoMode && videoError && (
        <div className="flex flex-col items-center justify-center text-center p-6 text-rose-300 max-w-md z-20">
          <div className="w-14 h-14 rounded-full bg-rose-950/70 border border-rose-700 flex items-center justify-center mb-3 text-rose-400">
            <AlertCircle className="w-7 h-7" />
          </div>
          <h3 className="text-base font-semibold text-white mb-1">Cannot Play Video File</h3>
          <p className="text-xs text-rose-200 mb-4">{videoError}</p>
          <button
            type="button"
            onClick={onClearVideo}
            className="px-4 py-2 bg-gray-800 hover:bg-gray-700 text-white text-xs font-medium rounded-lg transition"
          >
            Choose Another Video
          </button>
        </div>
      )}

      {/* Overlay Canvas and additional children */}
      {isStreaming && children}

      {/* --- VIDEO FILE MODE: NO VIDEO LOADED (UPLOAD DROPZONE) --- */}
      {isVideoMode && !isVideoLoaded && (
        <div
          onClick={() => fileInputRef.current?.click()}
          className="flex flex-col items-center justify-center text-center p-8 text-gray-400 cursor-pointer hover:bg-gray-900/60 transition w-full h-full"
        >
          <div className="w-16 h-16 rounded-full bg-indigo-950/70 border border-indigo-700/50 flex items-center justify-center mb-4 text-indigo-400 group-hover:scale-105 transition-transform">
            <Upload className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-semibold text-gray-200 mb-1">
            Upload Video for Fall Detection
          </h3>
          <p className="text-sm text-gray-400 max-w-sm mb-4">
            Drag and drop a video file here, or click to browse (MP4, AVI, MOV, WebM).
          </p>
          <button
            type="button"
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg shadow-sm transition flex items-center gap-2"
          >
            <FileVideo className="w-4 h-4" />
            <span>Select Video File</span>
          </button>
        </div>
      )}

      {/* --- VIDEO FILE MODE: CONTROLS OVERLAY (WHEN VIDEO IS LOADED) --- */}
      {isVideoMode && isVideoLoaded && (
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-gray-950/90 via-gray-950/60 to-transparent p-4 flex flex-col gap-2 transition-opacity z-10">
          {/* Timeline Scrubber */}
          <div className="flex items-center gap-3">
            <span className="text-xs font-mono text-gray-300 w-11 text-right">
              {formatVideoTime(currentTime)}
            </span>
            <input
              type="range"
              min={0}
              max={duration || 100}
              step={0.05}
              value={currentTime}
              onChange={(e) => onSeek?.(parseFloat(e.target.value))}
              className="flex-1 h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-indigo-500 hover:accent-indigo-400"
            />
            <span className="text-xs font-mono text-gray-400 w-11">
              {formatVideoTime(duration)}
            </span>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onPlayPause}
                className="p-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white transition shadow-sm"
                title={isPlaying ? 'Pause detection & video' : 'Play video & run detection'}
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
              </button>
              <button
                type="button"
                onClick={onRestart}
                className="p-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 transition"
                title="Restart from beginning"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={onToggleLoop}
                className={`p-2 rounded-lg text-xs font-medium transition flex items-center gap-1.5 ${
                  isLooping
                    ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'
                    : 'bg-gray-800 hover:bg-gray-700 text-gray-400'
                }`}
                title={isLooping ? 'Looping enabled' : 'Looping disabled'}
              >
                <Repeat className="w-4 h-4" />
                <span className="hidden sm:inline">{isLooping ? 'Loop On' : 'Loop Off'}</span>
              </button>
            </div>

            {/* Video File Name and Clear Button */}
            <div className="flex items-center gap-2">
              {videoFileName && (
                <span
                  className="text-xs text-gray-300 truncate max-w-[150px] sm:max-w-[220px] bg-gray-900/80 px-2 py-1 rounded border border-gray-800"
                  title={videoFileName}
                >
                  {videoFileName}
                </span>
              )}
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="text-xs px-2.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 transition flex items-center gap-1"
                title="Choose different video"
              >
                <Upload className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Change</span>
              </button>
              <button
                type="button"
                onClick={onClearVideo}
                className="p-1.5 rounded-lg bg-gray-800 hover:bg-rose-950/60 hover:text-rose-400 text-gray-400 transition"
                title="Remove video"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- CAMERA MODE PLACEHOLDERS --- */}
      {!isVideoMode && cameraStatus === 'idle' && (
        <div className="flex flex-col items-center justify-center text-center p-6 text-gray-400">
          <div className="w-16 h-16 rounded-full bg-gray-900 border border-gray-800 flex items-center justify-center mb-4 text-gray-500">
            <CameraOff className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-semibold text-gray-200 mb-1">Camera is off</h3>
          <p className="text-sm text-gray-400 max-w-sm">
            Click &ldquo;Start Camera&rdquo; below to grant camera access and begin live pose tracking.
          </p>
        </div>
      )}

      {!isVideoMode && cameraStatus === 'requesting' && (
        <div className="flex flex-col items-center justify-center text-center p-6 text-indigo-400">
          <div className="w-16 h-16 rounded-full bg-indigo-950/60 border border-indigo-800 flex items-center justify-center mb-4 animate-pulse">
            <Camera className="w-8 h-8 text-indigo-400" />
          </div>
          <h3 className="text-lg font-semibold text-gray-200 mb-1">
            Requesting camera access...
          </h3>
          <p className="text-sm text-gray-400 max-w-sm">
            Please approve the camera permission prompt in your browser.
          </p>
        </div>
      )}

      {!isVideoMode && cameraStatus === 'error' && (
        <div className="flex flex-col items-center justify-center text-center p-6 text-rose-400 max-w-md">
          <div className="w-16 h-16 rounded-full bg-rose-950/60 border border-rose-800 flex items-center justify-center mb-4 text-rose-400">
            <AlertCircle className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-semibold text-gray-200 mb-1">Camera Unavailable</h3>
          <p className="text-sm text-rose-300 mb-3">{cameraError?.message}</p>
          {cameraError?.details && (
            <p className="text-xs text-gray-500 font-mono bg-gray-900 p-2 rounded max-w-xs break-all">
              {cameraError.details}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
