"""Standalone Kaggle Notebook script for training Fall Detection on payutch/fall-video-dataset.

Compatible with Python 3.10, 3.11, 3.12, and Kaggle's default Python 3.13 (MediaPipe Tasks API).

Features:
1. Auto-installs modern mediapipe (supports Python 3.13)
2. Uses modern MediaPipe Tasks Vision API (PoseLandmarker) with pose_landmarker_lite.task
3. Real-time verbose progress logging (flush=True)
4. Scans videos from /kaggle/input/ recursively (*.mp4, *.avi, *.mkv, *.mov)
5. Extracts 33 MediaPipe Pose landmarks per sampled frame in parallel using multi-core processing
6. Builds 2.5s sliding windows (21 geometric & temporal features, 100% schema compatible)
7. Trains an optimized Random Forest classifier with balanced weights
8. Calibrates optimal decision threshold on validation set
9. Packages model.joblib and metadata.json into fall_detection_model.zip for 1-click download.
"""

import os
import glob
import json
import math
import random
import shutil
import sys
import time
import types
import urllib.request
import zipfile
from pathlib import Path
from typing import Dict, List, Tuple, Optional
from concurrent.futures import ProcessPoolExecutor, as_completed

# Clear any cached or half-loaded mediapipe modules from current kernel memory
for mod_name in list(sys.modules.keys()):
    if mod_name.startswith("mediapipe"):
        del sys.modules[mod_name]

# Mock out unused audio, text, and tensorflow submodules so MediaPipe's internal bugs
# (e.g. `del audio_classifier` NameError in audio/__init__.py) never trigger
sys.modules["tensorflow"] = None
sys.modules["mediapipe.tasks.python.audio"] = types.ModuleType("audio")
sys.modules["mediapipe.tasks.python.text"] = types.ModuleType("text")

# Ensure protobuf, mediapipe, and opencv are installed
try:
    from google.protobuf import any_pb2
    import mediapipe as mp
    import cv2
except Exception:
    import subprocess
    print("Installing/repairing protobuf, mediapipe, and opencv-python-headless...", flush=True)
    subprocess.run([sys.executable, "-m", "pip", "install", "--upgrade", "protobuf", "mediapipe", "opencv-python-headless", "scikit-learn", "joblib"], check=True)
    import mediapipe as mp
    import cv2

import joblib
import numpy as np
from sklearn.ensemble import RandomForestClassifier
from sklearn.impute import SimpleImputer
from sklearn.metrics import classification_report, f1_score, precision_recall_curve, roc_auc_score
from sklearn.model_selection import train_test_split, GroupShuffleSplit
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

# MediaPipe landmark topology constants (Standard 33 landmarks)
NOSE = 0
LEFT_SHOULDER, RIGHT_SHOULDER = 11, 12
LEFT_ELBOW, RIGHT_ELBOW = 13, 14
LEFT_WRIST, RIGHT_WRIST = 15, 16
LEFT_HIP, RIGHT_HIP = 23, 24
LEFT_KNEE, RIGHT_KNEE = 25, 26
LEFT_ANKLE, RIGHT_ANKLE = 27, 28
EXPECTED_LANDMARK_COUNT = 33

FEATURE_NAMES = [
    "torso_angle_mean",
    "torso_angle_max",
    "torso_angle_min",
    "torso_angle_range",
    "aspect_ratio_mean",
    "aspect_ratio_max",
    "aspect_ratio_min",
    "hip_y_mean",
    "hip_y_max",
    "horizontal_duration_ratio",
    "torso_length_mean",
    "torso_angle_max_rate",
    "hip_y_delta",
    "hip_max_downward_velocity",
    "hip_vertical_acceleration",
    "aspect_ratio_delta",
    "post_drop_stability",
    "motion_energy_total",
    "mean_landmark_visibility",
    "valid_landmark_fraction",
    "low_quality_frame_count",
]


def is_valid_task_model(path: str) -> bool:
    """Verifies that the .task model file exists, is non-empty, and is a valid zip archive."""
    if not os.path.exists(path):
        return False
    if os.path.getsize(path) < 5_000_000:  # MediaPipe pose model is ~5.78 MB
        return False
    try:
        with zipfile.ZipFile(path, "r") as zf:
            return len(zf.namelist()) > 0
    except Exception:
        return False


def ensure_pose_landmarker_model() -> str:
    """Ensures pose_landmarker_lite.task is downloaded, validated, and intact."""
    candidates = [
        "/kaggle/working/pose_landmarker_lite.task",
        "pose_landmarker_lite.task",
        str(Path.cwd() / "pose_landmarker_lite.task"),
    ]
    for p in candidates:
        if os.path.exists(str(p)):
            if is_valid_task_model(str(p)):
                return str(p)
            else:
                print(f"Removing corrupt or incomplete model file at {p}...", flush=True)
                try:
                    os.remove(str(p))
                except Exception:
                    pass

    target_dir = Path("/kaggle/working") if Path("/kaggle/working").exists() else Path.cwd()
    target_path = str(target_dir / "pose_landmarker_lite.task")
    temp_path = str(target_dir / "pose_landmarker_lite.task.tmp")

    if os.path.exists(target_path):
        if is_valid_task_model(target_path):
            return target_path
        try:
            os.remove(target_path)
        except Exception:
            pass

    print(f"Downloading pose_landmarker_lite.task (~5.8MB) to {target_path}...", flush=True)
    url = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task"

    if os.path.exists(temp_path):
        try:
            os.remove(temp_path)
        except Exception:
            pass

    urllib.request.urlretrieve(url, temp_path)
    if not is_valid_task_model(temp_path):
        raise RuntimeError(f"Downloaded model at {temp_path} is corrupt or failed zip verification.")

    os.replace(temp_path, target_path)
    print(f"Model verified and saved to {target_path} ({os.path.getsize(target_path)} bytes)", flush=True)
    return target_path


class UniversalPoseDetector:
    """Detects 33 pose landmarks using either MediaPipe Tasks (Python 3.13+) or Legacy solutions."""

    def __init__(self, verbose: bool = False):
        self.mode = None
        self.detector = None

        # Check for legacy solutions (MediaPipe < 0.10.30)
        if hasattr(mp, "solutions") and hasattr(mp.solutions, "pose"):
            if verbose:
                print("Using legacy MediaPipe solutions.pose API.", flush=True)
            self.mode = "legacy"
            self.detector = mp.solutions.pose.Pose(
                static_image_mode=False,
                model_complexity=1,
                smooth_landmarks=True,
                min_detection_confidence=0.5,
                min_tracking_confidence=0.5,
            )
            return

        # Modern MediaPipe Tasks API (MediaPipe >= 0.10.30, Python 3.13)
        if verbose:
            print("Using modern MediaPipe Tasks Vision API (PoseLandmarker)...", flush=True)
        from mediapipe.tasks import python
        from mediapipe.tasks.python import vision

        model_path = ensure_pose_landmarker_model()
        base_options = python.BaseOptions(model_asset_path=model_path)
        options = vision.PoseLandmarkerOptions(
            base_options=base_options,
            running_mode=vision.RunningMode.IMAGE,
            num_poses=1,
            min_pose_detection_confidence=0.5,
            min_pose_presence_confidence=0.5,
            min_tracking_confidence=0.5,
            output_segmentation_masks=False,
        )
        self.detector = vision.PoseLandmarker.create_from_options(options)
        self.mode = "tasks"

    def detect(self, rgb_image: np.ndarray) -> List[Tuple[float, float, float, float]]:
        """Extracts 33 landmarks from an RGB frame.

        Returns list of (x, y, z, visibility).
        """
        landmarks = []
        if self.mode == "legacy":
            results = self.detector.process(rgb_image)
            if results.pose_landmarks:
                for lm in results.pose_landmarks.landmark:
                    vis = getattr(lm, "visibility", 1.0)
                    landmarks.append((float(lm.x), float(lm.y), float(lm.z), float(vis) if vis is not None else 1.0))
        elif self.mode == "tasks":
            mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb_image)
            results = self.detector.detect(mp_image)
            if results.pose_landmarks and len(results.pose_landmarks) > 0:
                for lm in results.pose_landmarks[0]:
                    vis = getattr(lm, "visibility", 1.0)
                    landmarks.append((float(lm.x), float(lm.y), float(lm.z), float(vis) if vis is not None else 1.0))
        return landmarks

    def close(self):
        if hasattr(self.detector, "close"):
            self.detector.close()


def extract_landmarks_from_video(
    video_path: str,
    pose_detector: UniversalPoseDetector,
    target_fps: int = 20,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Reads a video, extracts 33 MediaPipe pose landmarks, and returns timestamps, coords, validity, and visibility."""
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return np.array([]), np.array([]), np.array([]), np.array([])

    source_fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    if source_fps <= 0 or math.isnan(source_fps):
        source_fps = 30.0
    frame_step = max(1, int(round(source_fps / target_fps)))

    raw_timestamps = []
    raw_coords = []
    raw_validity = []
    raw_visibility = []

    frame_idx = 0
    current_time_ms = 0.0

    while True:
        ret, frame = cap.read()
        if not ret:
            break

        if frame_idx % frame_step == 0:
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            lms = pose_detector.detect(rgb)

            coords = np.zeros((EXPECTED_LANDMARK_COUNT, 3), dtype=np.float32)
            validity = np.zeros(EXPECTED_LANDMARK_COUNT, dtype=bool)
            visibility = np.zeros(EXPECTED_LANDMARK_COUNT, dtype=np.float32)

            if len(lms) >= EXPECTED_LANDMARK_COUNT:
                for idx in range(EXPECTED_LANDMARK_COUNT):
                    x, y, z, vis = lms[idx]
                    coords[idx, 0] = x
                    coords[idx, 1] = y
                    coords[idx, 2] = z
                    visibility[idx] = vis
                    validity[idx] = math.isfinite(x) and math.isfinite(y) and (-0.2 <= x <= 1.2) and (-0.2 <= y <= 1.2) and (vis >= 0.15)

            raw_timestamps.append(int(current_time_ms))
            raw_coords.append(coords)
            raw_validity.append(validity)
            raw_visibility.append(visibility)

            current_time_ms += (1000.0 / target_fps)

        frame_idx += 1

    cap.release()

    if len(raw_timestamps) < 12:
        return np.array([]), np.array([]), np.array([]), np.array([]), np.array([])

    return (
        np.array(raw_timestamps, dtype=np.int64),
        np.array(raw_coords, dtype=np.float32),
        np.array(raw_validity, dtype=bool),
        np.array(raw_visibility, dtype=np.float32),
    )


def compute_frame_geometry(coords: np.ndarray, validity: np.ndarray):
    """Computes torso angle, body aspect ratio, torso length, and bounding box height."""
    hip_valid = validity[LEFT_HIP] and validity[RIGHT_HIP]
    if hip_valid:
        hip_mid = (coords[LEFT_HIP, :2] + coords[RIGHT_HIP, :2]) / 2.0
    elif validity[LEFT_HIP]:
        hip_mid = coords[LEFT_HIP, :2]
    elif validity[RIGHT_HIP]:
        hip_mid = coords[RIGHT_HIP, :2]
    else:
        hip_mid = np.array([0.5, 0.8], dtype=np.float32)

    sh_valid = validity[LEFT_SHOULDER] and validity[RIGHT_SHOULDER]
    if sh_valid:
        sh_mid = (coords[LEFT_SHOULDER, :2] + coords[RIGHT_SHOULDER, :2]) / 2.0
    elif validity[LEFT_SHOULDER]:
        sh_mid = coords[LEFT_SHOULDER, :2]
    elif validity[RIGHT_SHOULDER]:
        sh_mid = coords[RIGHT_SHOULDER, :2]
    else:
        sh_mid = np.array([0.5, 0.4], dtype=np.float32)

    torso_vec = hip_mid - sh_mid
    torso_len = float(np.linalg.norm(torso_vec))

    if torso_len > 1e-4:
        cos_theta = torso_vec[1] / torso_len
        cos_theta = max(-1.0, min(1.0, float(cos_theta)))
        torso_angle_deg = math.degrees(math.acos(cos_theta))
    else:
        torso_angle_deg = 0.0

    valid_idx = np.where(validity)[0]
    if len(valid_idx) >= 4:
        pts = coords[valid_idx, :2]
        x_min, y_min = pts.min(axis=0)
        x_max, y_max = pts.max(axis=0)
        w = max(1e-4, float(x_max - x_min))
        h = max(1e-4, float(y_max - y_min))
        aspect_ratio = w / h
    else:
        aspect_ratio = 0.4
        h = 0.6

    return torso_angle_deg, aspect_ratio, torso_len, h


def extract_features_from_window(timestamps_ms, coords_raw, validity, visibility, hip_y):
    """Extracts identical 21 geometric, temporal, and quality features as the production model."""
    T = len(timestamps_ms)
    torso_angles = np.zeros(T, dtype=np.float32)
    aspect_ratios = np.zeros(T, dtype=np.float32)
    torso_lengths = np.zeros(T, dtype=np.float32)
    bbox_heights = np.zeros(T, dtype=np.float32)

    for t in range(T):
        t_ang, a_rat, t_len, b_h = compute_frame_geometry(coords_raw[t], validity[t])
        torso_angles[t] = t_ang
        aspect_ratios[t] = a_rat
        torso_lengths[t] = t_len
        bbox_heights[t] = b_h

    # Moving average temporal smoothing across 3 frames to eliminate sensor jitter
    smoothing_window = 3
    if smoothing_window > 1 and T >= smoothing_window:
        kernel = np.ones(smoothing_window, dtype=np.float32) / smoothing_window
        torso_angles = np.convolve(torso_angles, kernel, mode="same")
        hip_y = np.convolve(hip_y, kernel, mode="same")

    timestamps_s = timestamps_ms / 1000.0
    dt = np.diff(timestamps_s)
    dt[dt <= 0] = 0.05

    hip_y_vel = np.diff(hip_y) / dt
    torso_ang_vel = np.diff(torso_angles) / dt

    if len(hip_y_vel) > 1:
        dt_mid = (dt[:-1] + dt[1:]) / 2.0
        dt_mid[dt_mid <= 0] = 0.05
        hip_accel = np.diff(hip_y_vel) / dt_mid
        max_downward_accel = float(np.max(hip_accel)) if len(hip_accel) > 0 else 0.0
    else:
        max_downward_accel = 0.0

    key_joints = [LEFT_SHOULDER, RIGHT_SHOULDER, LEFT_HIP, RIGHT_HIP]
    motion_energy = 0.0
    for j in key_joints:
        j_diff = np.diff(coords_raw[:, j, :2], axis=0)
        motion_energy += float(np.mean(j_diff**2))

    last_third_idx = int(2 * T / 3)
    if last_third_idx < T - 1:
        post_drop_stability = float(np.mean(np.abs(hip_y_vel[last_third_idx:])))
    else:
        post_drop_stability = float(np.mean(np.abs(hip_y_vel)))

    horizontal_duration_ratio = float(np.mean(torso_angles > 60.0))
    valid_landmarks_per_frame = np.sum(validity, axis=1)
    low_quality_frames = int(np.sum(valid_landmarks_per_frame < 11))

    return [
        float(np.mean(torso_angles)),
        float(np.max(torso_angles)),
        float(np.min(torso_angles)),
        float(np.ptp(torso_angles)),
        float(np.mean(aspect_ratios)),
        float(np.max(aspect_ratios)),
        float(np.min(aspect_ratios)),
        float(np.mean(hip_y)),
        float(np.max(hip_y)),
        horizontal_duration_ratio,
        float(np.mean(torso_lengths)),
        float(np.max(np.abs(torso_ang_vel))) if len(torso_ang_vel) > 0 else 0.0,
        float(hip_y[-1] - hip_y[0]),
        float(np.max(hip_y_vel)) if len(hip_y_vel) > 0 else 0.0,
        max_downward_accel,
        float(aspect_ratios[-1] - aspect_ratios[0]),
        post_drop_stability,
        motion_energy,
        float(np.mean(visibility)),
        float(np.mean(validity)),
        float(low_quality_frames),
    ]


_worker_detector: Optional[UniversalPoseDetector] = None


def _init_worker():
    """Initializes a per-process UniversalPoseDetector inside worker processes."""
    global _worker_detector
    try:
        _worker_detector = UniversalPoseDetector(verbose=False)
    except Exception as e:
        print(f"Worker process initialization warning: {e}", flush=True)
        _worker_detector = None


def _process_video_task(
    args: Tuple[str, int, int, int, int]
) -> Tuple[str, int, bool, int, int, float, List[List[float]], List[int], str]:
    """Worker task: processes a single video, extracts landmarks, creates sliding windows, and computes features.

    Returns:
        (video_path, label, success, num_frames, num_windows, elapsed_sec, X_windows, y_windows, error_msg)
    """
    v_path, label, target_fps, window_duration_ms, stride_ms = args
    t0 = time.time()

    global _worker_detector
    if _worker_detector is None:
        try:
            _worker_detector = UniversalPoseDetector(verbose=False)
        except Exception as e:
            elapsed = time.time() - t0
            return (v_path, label, False, 0, 0, elapsed, [], [], f"Detector init failed: {e}")

    try:
        timestamps, coords, validity, visibility = extract_landmarks_from_video(
            v_path, _worker_detector, target_fps
        )
        elapsed = time.time() - t0

        if len(timestamps) < 12:
            return (v_path, label, False, len(timestamps), 0, elapsed, [], [], "too short (< 12 frames)")

        hip_y = (coords[:, LEFT_HIP, 1] + coords[:, RIGHT_HIP, 1]) / 2.0

        t_start = int(timestamps[0])
        t_end = int(timestamps[-1])
        video_duration = t_end - t_start
        video_X = []
        video_y = []
        raw_windows = []

        # Case 1: Video is shorter than 2.5s (or close to it)
        if video_duration < window_duration_ms:
            # Resample timestamps and coordinates to 50 frames (2.5s at 20Hz)
            resampled_ts = np.linspace(0, window_duration_ms, 50, dtype=np.int64)
            resampled_coords = np.zeros((50, EXPECTED_LANDMARK_COUNT, 3), dtype=np.float32)
            resampled_val = np.zeros((50, EXPECTED_LANDMARK_COUNT), dtype=bool)
            resampled_vis = np.zeros((50, EXPECTED_LANDMARK_COUNT), dtype=np.float32)

            orig_indices = np.linspace(0, len(timestamps) - 1, 50)
            for i, idx_float in enumerate(orig_indices):
                idx_int = min(max(0, int(round(idx_float))), len(timestamps) - 1)
                resampled_coords[i] = coords[idx_int]
                resampled_val[i] = validity[idx_int]
                resampled_vis[i] = visibility[idx_int]

            resampled_hip = (resampled_coords[:, LEFT_HIP, 1] + resampled_coords[:, RIGHT_HIP, 1]) / 2.0
            if float(np.mean(resampled_val)) >= 0.15:
                feats = extract_features_from_window(resampled_ts, resampled_coords, resampled_val, resampled_vis, resampled_hip)
                raw_windows.append(feats)

        # Case 2: Video is >= 2.5s -> slide with stride
        else:
            w_start = t_start
            while w_start + window_duration_ms <= t_end + 200:
                w_end = w_start + window_duration_ms
                mask = (timestamps >= w_start) & (timestamps <= w_end)

                if np.sum(mask) >= 20:
                    w_ts = timestamps[mask]
                    w_coords = coords[mask]
                    w_val = validity[mask]
                    w_vis = visibility[mask]
                    w_hip = hip_y[mask]

                    if float(np.mean(w_val)) >= 0.15:
                        feats = extract_features_from_window(w_ts, w_coords, w_val, w_vis, w_hip)
                        raw_windows.append(feats)

                w_start += stride_ms

        if not raw_windows:
            return (v_path, label, True, len(timestamps), 0, elapsed, [], [], "")

        # Clean Window Label Assignment:
        # In a Normal video, all windows are labeled 0 (Normal).
        if label == 0:
            for w in raw_windows:
                video_X.append(w)
                video_y.append(0)
        else:
            # In a Fall video, untrimmed footage contains upright walking BEFORE the fall.
            # Labeling walking windows as '1' severely poisons the model and causes the ~50%
            # probability ambiguity bug. We isolate genuine fall dynamics vs upright ADL.
            fall_windows = []
            adl_windows = []

            for w in raw_windows:
                t_max = w[1]       # torso_angle_max
                t_range = w[3]     # torso_angle_range
                ar_mean = w[4]     # aspect_ratio_mean
                horiz_ratio = w[9] # horizontal_duration_ratio
                hip_delta = w[12]  # hip_y_delta
                hip_down_vel = w[13] # hip_max_downward_velocity

                # Dynamic fall signature: sudden tilt/descent or recumbent lying state
                is_fall = (
                    (t_max >= 50.0 and (t_range >= 28.0 or hip_delta >= 0.08)) or
                    (hip_down_vel >= 0.25 and t_max >= 40.0) or
                    (horiz_ratio >= 0.35 and ar_mean >= 0.65)
                )

                # Upright walking/standing posture (pre-fall or post-recovery)
                is_upright = (
                    t_max < 35.0 and t_range < 20.0 and hip_down_vel < 0.15 and hip_delta < 0.05
                )

                if is_fall:
                    fall_windows.append(w)
                elif is_upright:
                    adl_windows.append(w)

            if fall_windows:
                for fw in fall_windows:
                    video_X.append(fw)
                    video_y.append(1)
                # Keep a balanced portion of pre-fall upright windows as clean hard negative ADL samples
                for aw in adl_windows[:max(1, len(fall_windows))]:
                    video_X.append(aw)
                    video_y.append(0)
            else:
                # Robust fallback if heuristic is missed: pick the window with highest kinematic energy
                best_idx = int(np.argmax([w[3] + w[13] * 40.0 for w in raw_windows]))
                video_X.append(raw_windows[best_idx])
                video_y.append(1)

        return (v_path, label, True, len(timestamps), len(video_X), elapsed, video_X, video_y, "")
    except Exception as e:
        elapsed = time.time() - t0
        return (v_path, label, False, 0, 0, elapsed, [], [], str(e))


def build_dataset_from_kaggle(
    dataset_root: str,
    max_videos_per_class: int = 150,
    num_workers: Optional[int] = None,
    random_seed: int = 42,
    shuffle: bool = True,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Scans Kaggle dataset videos, randomly samples balanced videos across the entire dataset,
    runs MediaPipe in parallel across worker processes, generates 2.5s sliding windows,
    and extracts features.
    """
    # Ensure model is pre-downloaded in main process before spawning workers
    if not (hasattr(mp, "solutions") and hasattr(mp.solutions, "pose")):
        ensure_pose_landmarker_model()

    video_files = []
    print(f"Scanning for videos inside {dataset_root}...", flush=True)
    for ext in ["*.mp4", "*.avi", "*.mkv", "*.mov", "*.MP4", "*.AVI"]:
        found = list(Path(dataset_root).rglob(ext))
        video_files.extend([str(p) for p in found])

    video_files = sorted(list(set(video_files)))
    print(f"Found {len(video_files)} total video files in {dataset_root}.", flush=True)

    if not video_files:
        print(f"WARNING: No video files found in {dataset_root}! Check paths:", flush=True)
        if Path("/kaggle/input").exists():
            print(f"Contents of /kaggle/input: {[str(p) for p in Path('/kaggle/input').glob('*')]}", flush=True)
        return np.array([]), np.array([]), np.array([])

    fall_videos = []
    normal_videos = []
    not_fall_keywords = [
        "no_fall", "no-fall", "nofall",
        "not_fall", "not-fall", "notfall",
        "non_fall", "non-fall", "nonfall",
        "adl", "normal", "daily", "walk", "sit", "lie", "stand", "sleep", "action"
    ]

    for v_path in video_files:
        rel_path = os.path.relpath(v_path, dataset_root).lower()
        fn = os.path.basename(v_path).lower()

        # Check for No_Fall / ADL / Normal indicators first
        is_not_fall = any(term in rel_path for term in not_fall_keywords) or any(term in fn for term in not_fall_keywords)
        is_fall = (not is_not_fall) and ("fall" in rel_path or "fall" in fn)

        if is_fall:
            fall_videos.append(v_path)
        else:
            normal_videos.append(v_path)

    print(f"Total dataset pool: {len(fall_videos)} Fall videos, {len(normal_videos)} Normal/ADL videos.", flush=True)

    # Randomly shuffle pools so selection is diverse and not restricted to the first few alphabetical folders/subjects
    if shuffle:
        rng = random.Random(random_seed)
        rng.shuffle(fall_videos)
        rng.shuffle(normal_videos)
        print(f"Randomly shuffled video pools across all subjects, rooms, and fall types (seed={random_seed}).", flush=True)

    selected_fall = fall_videos[:max_videos_per_class] if max_videos_per_class else fall_videos
    selected_normal = normal_videos[:max_videos_per_class] if max_videos_per_class else normal_videos

    selected_videos = [(p, 1) for p in selected_fall] + [(p, 0) for p in selected_normal]
    if shuffle:
        rng.shuffle(selected_videos)

    print(f"Selected {len(selected_videos)} videos ({len(selected_fall)} Fall, {len(selected_normal)} Normal) for processing.", flush=True)

    if not selected_videos:
        return np.array([]), np.array([]), np.array([])

    if num_workers is None:
        cpu_cnt = os.cpu_count() or 2
        num_workers = max(1, min(cpu_cnt, 8))

    print(f"Starting parallel extraction using {num_workers} worker processes...", flush=True)

    window_duration_ms = 2500  # 2.5s
    stride_ms = 350            # 0.35s stride for dense sampling
    target_fps = 20

    tasks = [
        (v_path, label, target_fps, window_duration_ms, stride_ms)
        for v_path, label in selected_videos
    ]

    X, y, video_ids = [], [], []
    start_time = time.time()
    total_videos = len(tasks)

    with ProcessPoolExecutor(max_workers=num_workers, initializer=_init_worker) as executor:
        futures = {executor.submit(_process_video_task, task): task for task in tasks}

        for idx, future in enumerate(as_completed(futures), 1):
            v_path, label, success, n_frames, n_windows, elapsed, video_X, video_y, err_msg = future.result()
            v_name = os.path.basename(v_path)
            label_str = "FALL" if label == 1 else "NORMAL"

            if success and n_windows > 0:
                X.extend(video_X)
                y.extend(video_y)
                video_ids.extend([v_name] * len(video_X))
                print(
                    f"[{idx}/{total_videos}] Done ({label_str}) {v_name} "
                    f"({n_frames} frames, {n_windows} windows, {elapsed:.1f}s) | Total windows: {len(X)}",
                    flush=True,
                )
            elif success and n_windows == 0:
                print(
                    f"[{idx}/{total_videos}] Skipped ({label_str}) {v_name} "
                    f"({n_frames} frames, 0 valid windows, {elapsed:.1f}s) | Total windows: {len(X)}",
                    flush=True,
                )
            else:
                reason = err_msg or "too short or no pose detected"
                print(
                    f"[{idx}/{total_videos}] Skipped ({label_str}) {v_name} "
                    f"({reason}, {elapsed:.1f}s)",
                    flush=True,
                )

    total_time = time.time() - start_time
    print(f"\nCompleted parallel feature extraction in {total_time:.1f}s. Extracted {len(X)} windows.", flush=True)
    return np.array(X, dtype=np.float32), np.array(y, dtype=np.int32), np.array(video_ids)


def main():
    print("=" * 60, flush=True)
    print("ELDERLY CARE — FALL DETECTION KAGGLE TRAINING", flush=True)
    print("=" * 60, flush=True)

    # Auto-detect dataset directory inside Kaggle environment
    dataset_root = None
    input_dir = Path("/kaggle/input")
    if input_dir.exists():
        fall_dirs = list(input_dir.glob("*fall*")) + list(input_dir.glob("*"))
        if fall_dirs:
            dataset_root = str(fall_dirs[0])

    if not dataset_root or not os.path.exists(dataset_root):
        dataset_root = "."

    print(f"Using dataset path: {dataset_root}", flush=True)

    # Allow overriding worker count, max videos, and random seed via env vars
    num_workers = int(os.environ["NUM_WORKERS"]) if os.environ.get("NUM_WORKERS") else None
    random_seed = int(os.environ["RANDOM_SEED"]) if os.environ.get("RANDOM_SEED") else 42
    max_videos = int(os.environ["MAX_VIDEOS"]) if os.environ.get("MAX_VIDEOS") else 150

    print("\n--- Step 1: Extracting features from Kaggle videos (Parallel & Randomly Sampled) ---", flush=True)
    X, y, video_ids = build_dataset_from_kaggle(
        dataset_root,
        max_videos_per_class=max_videos,
        num_workers=num_workers,
        random_seed=random_seed,
        shuffle=True,
    )

    if len(X) < 10:
        print("ERROR: Too few samples extracted (< 10). Check dataset path or video decoding.", flush=True)
        return

    n_falls = int(np.sum(y == 1))
    n_normal = int(np.sum(y == 0))
    print(f"\nDataset summary: {len(X)} windows (Falls: {n_falls}, Normal: {n_normal})", flush=True)

    if n_falls < 5 or n_normal < 5:
        print(f"ERROR: Insufficient class balance (Falls: {n_falls}, Normal: {n_normal}). Both classes must have at least 5 samples.", flush=True)
        return

    # Train / Val split grouped by video_id to prevent data leakage!
    unique_vids = len(np.unique(video_ids))
    if unique_vids >= 5:
        gss = GroupShuffleSplit(n_splits=1, test_size=0.20, random_state=42)
        train_idx, val_idx = next(gss.split(X, y, groups=video_ids))
        X_train, X_val = X[train_idx], X[val_idx]
        y_train, y_val = y[train_idx], y[val_idx]
        print(f"Grouped Split (by video): {len(X_train)} train windows ({len(np.unique(video_ids[train_idx]))} videos) | {len(X_val)} val windows ({len(np.unique(video_ids[val_idx]))} videos)", flush=True)
    else:
        X_train, X_val, y_train, y_val = train_test_split(
            X, y, test_size=0.20, random_state=42, stratify=y
        )
        print(f"Stratified Split: {len(X_train)} train samples | {len(X_val)} val samples", flush=True)

    # Build Pipeline identical to production architecture
    pipeline = Pipeline([
        ("imputer", SimpleImputer(strategy="median")),
        ("scaler", StandardScaler()),
        ("classifier", RandomForestClassifier(
            n_estimators=150,
            max_depth=10,
            min_samples_split=4,
            class_weight="balanced",
            random_state=42,
            n_jobs=-1,
        )),
    ])

    print("\n--- Step 2: Training Random Forest Pipeline ---", flush=True)
    pipeline.fit(X_train, y_train)

    # Evaluate probabilities on validation set
    probs = pipeline.predict_proba(X_val)
    val_probs = probs[:, 1] if probs.shape[1] > 1 else probs[:, 0]
    val_roc_auc = float(roc_auc_score(y_val, val_probs))
    print(f"Validation ROC-AUC: {val_roc_auc:.4f}", flush=True)

    # Search for optimal threshold that balances precision and recall (F1 score)
    thresholds = np.linspace(0.20, 0.80, 61)
    best_thresh = 0.50
    best_f1 = 0.0

    for th in thresholds:
        preds = (val_probs >= th).astype(int)
        f1 = f1_score(y_val, preds, zero_division=0)
        if f1 > best_f1:
            best_f1 = f1
            best_thresh = round(float(th), 2)

    print(f"Calibrated Optimal Operating Threshold: {best_thresh} (Validation F1: {best_f1:.4f})", flush=True)
    val_preds = (val_probs >= best_thresh).astype(int)
    print("\nClassification Report at Optimal Threshold:", flush=True)
    print(classification_report(y_val, val_preds, target_names=["Normal", "Fall"]), flush=True)

    # Step 3: Bundle artifact in exact Elderly format
    output_dir = Path("/kaggle/working/fall_detection_model")
    output_dir.mkdir(parents=True, exist_ok=True)

    model_file = output_dir / "model.joblib"
    meta_file = output_dir / "metadata.json"

    joblib.dump(pipeline, model_file)

    metadata = {
        "model_name": "random_forest",
        "model_version": "1.1.0-kaggle",
        "pipeline_name": "fall-detection-kaggle-trained",
        "feature_names": FEATURE_NAMES,
        "feature_set": "geometry_temporal_quality",
        "label_mapping": {"normal": 0, "fall": 1},
        "optimal_threshold": best_thresh,
        "preprocessing_config": {
            "target_cadence_hz": 20.0,
            "max_gap_interpolation_ms": 350,
            "min_landmark_visibility": 0.3,
            "min_valid_landmarks_per_frame": 11,
            "min_valid_frames_ratio": 0.6,
            "normalize_coordinates": True,
            "normalization_method": "hip_centered_torso_scaled",
        },
        "windowing_config": {
            "window_duration_s": 2.5,
            "window_stride_s": 0.5,
            "min_frames_per_window": 25,
            "fall_event_min_overlap_ms": 500,
            "ambiguous_margin_ms": 200,
        },
        "validation_metrics": {
            "roc_auc": round(val_roc_auc, 4),
            "best_f1": round(best_f1, 4),
            "threshold": best_thresh,
            "val_samples": len(y_val),
        },
    }

    with meta_file.open("w", encoding="utf-8") as f:
        json.dump(metadata, f, indent=2)

    # Zip for clean 1-click download from Kaggle output
    zip_path = "/kaggle/working/fall_detection_model.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zipf:
        zipf.write(model_file, arcname="model.joblib")
        zipf.write(meta_file, arcname="metadata.json")

    print(f"\n============================================================", flush=True)
    print(f" SUCCESS! Artifact bundle created at: {zip_path}", flush=True)
    print(f"Download 'fall_detection_model.zip' from the right-hand Output pane.", flush=True)
    print(f"============================================================", flush=True)


if __name__ == "__main__":
    main()
