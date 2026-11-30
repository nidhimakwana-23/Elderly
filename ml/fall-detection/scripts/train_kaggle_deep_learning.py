"""Standalone Kaggle Notebook script for Deep Learning Fall Detection on payutch/fall-video-dataset.

Hardware Acceleration:
- Uses NVIDIA GPU (T4, P100, or V100) via PyTorch with CUDA for high-speed model training.
- Uses multi-core CPU parallelism for MediaPipe pose extraction.

Architecture:
- TemporalPoseAttentionNetwork (TPAN):
  1. 1D Temporal Convolutions (spatial-temporal coordinate feature extraction)
  2. Bidirectional GRU (temporal sequence modelling across 2.5s / 50 frames)
  3. Self-Attention Pooling (focuses on the exact moment of impact / collapse)
  4. Fully Connected Classification Head with Dropout

Features:
- Normalized 3D Coordinates: Hip-centered and torso-scaled (invariant to subject distance & camera zoom)
- Joint Velocity Deltas: Explicit frame-to-frame velocity vectors (dx, dy, dz)
- Symmetrical Horizontal Flip Data Augmentation
- GroupShuffleSplit by video_id (Zero validation data leakage)
- Dynamic Window Labeling: Separates genuine fall dynamics from pre-fall upright walking
- Dual Export:
  1. PyTorch weights (fall_detection_deep.pth)
  2. ONNX model (model.onnx) for direct deployment in FastAPI or in-browser ONNX Runtime Web
- Packaged into fall_detection_deep_model.zip for 1-click download from Kaggle output.
"""

import glob
import json
import math
import os
import random
import shutil
import sys
import time
import types
import urllib.request
import zipfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# Clear any cached or half-loaded mediapipe modules from current kernel memory
for mod_name in list(sys.modules.keys()):
    if mod_name.startswith("mediapipe"):
        del sys.modules[mod_name]

# Mock out unused audio, text, and tensorflow submodules so MediaPipe's internal bugs never trigger
sys.modules["tensorflow"] = None
sys.modules["mediapipe.tasks.python.audio"] = types.ModuleType("audio")
sys.modules["mediapipe.tasks.python.text"] = types.ModuleType("text")

# Ensure dependencies are available
try:
    import cv2
    import mediapipe as mp
    import numpy as np
    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader, Dataset
except Exception:
    import subprocess
    print("Installing required dependencies (mediapipe, opencv-python-headless, onnx)...", flush=True)
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "--upgrade", "mediapipe", "opencv-python-headless", "onnx", "scikit-learn"],
        check=True,
    )
    import cv2
    import mediapipe as mp
    import numpy as np
    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader, Dataset

from sklearn.metrics import classification_report, f1_score, roc_auc_score
from sklearn.model_selection import GroupShuffleSplit

# MediaPipe landmark topology constants (Standard 33 landmarks)
NOSE = 0
LEFT_SHOULDER, RIGHT_SHOULDER = 11, 12
LEFT_ELBOW, RIGHT_ELBOW = 13, 14
LEFT_WRIST, RIGHT_WRIST = 15, 16
LEFT_HIP, RIGHT_HIP = 23, 24
LEFT_KNEE, RIGHT_KNEE = 25, 26
LEFT_ANKLE, RIGHT_ANKLE = 27, 28
EXPECTED_LANDMARK_COUNT = 33

# Pairs to swap during horizontal flip data augmentation
FLIP_JOINT_PAIRS = [
    (11, 12),  # Shoulders
    (13, 14),  # Elbows
    (15, 16),  # Wrists
    (17, 18), (19, 20), (21, 22),  # Hands
    (23, 24),  # Hips
    (25, 26),  # Knees
    (27, 28),  # Ankles
    (29, 30), (31, 32),  # Feet
    (1, 4), (2, 5), (3, 6), (7, 8), (9, 10),  # Face
]

WINDOW_FRAMES = 50       # 2.5s at 20 Hz
NUM_LANDMARKS = 33
COORDS_PER_LM = 3        # x, y, z
INPUT_FEATURES = NUM_LANDMARKS * COORDS_PER_LM * 2  # 33 * 3 * 2 (coords + deltas) = 198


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
    """Detects 33 pose landmarks using MediaPipe Tasks or Legacy solutions."""

    def __init__(self, verbose: bool = False):
        self.mode = None
        self.detector = None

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
    """Reads video, extracts landmarks, returns (timestamps_ms, coords, validity, visibility)."""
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
        return np.array([]), np.array([]), np.array([]), np.array([])

    return (
        np.array(raw_timestamps, dtype=np.int64),
        np.array(raw_coords, dtype=np.float32),
        np.array(raw_validity, dtype=bool),
        np.array(raw_visibility, dtype=np.float32),
    )


def normalize_window_pose_sequence(coords: np.ndarray, validity: np.ndarray) -> np.ndarray:
    """Normalizes (50, 33, 3) landmarks by hip-center anchor and torso scale.

    Also appends frame-to-frame velocity deltas, producing (50, 198) normalized input features.
    """
    T = len(coords)
    norm_coords = np.copy(coords)

    for t in range(T):
        # Hip center anchor
        hip_valid = validity[t, LEFT_HIP] and validity[t, RIGHT_HIP]
        if hip_valid:
            hip_mid = (coords[t, LEFT_HIP] + coords[t, RIGHT_HIP]) / 2.0
        elif validity[t, LEFT_HIP]:
            hip_mid = coords[t, LEFT_HIP]
        elif validity[t, RIGHT_HIP]:
            hip_mid = coords[t, RIGHT_HIP]
        else:
            hip_mid = np.array([0.5, 0.7, 0.0], dtype=np.float32)

        # Shoulder center
        sh_valid = validity[t, LEFT_SHOULDER] and validity[t, RIGHT_SHOULDER]
        if sh_valid:
            sh_mid = (coords[t, LEFT_SHOULDER] + coords[t, RIGHT_SHOULDER]) / 2.0
        elif validity[t, LEFT_SHOULDER]:
            sh_mid = coords[t, LEFT_SHOULDER]
        elif validity[t, RIGHT_SHOULDER]:
            sh_mid = coords[t, RIGHT_SHOULDER]
        else:
            sh_mid = np.array([0.5, 0.3, 0.0], dtype=np.float32)

        torso_len = float(np.linalg.norm(sh_mid[:2] - hip_mid[:2]))
        scale = max(0.08, torso_len)

        # Center at hips and scale by torso length
        norm_coords[t] = (coords[t] - hip_mid) / scale

    # Velocity deltas (first frame has 0 delta)
    deltas = np.zeros_like(norm_coords)
    deltas[1:] = norm_coords[1:] - norm_coords[:-1]

    # Flatten coordinates (50, 99) and deltas (50, 99) -> (50, 198)
    coords_flat = norm_coords.reshape(T, -1)
    deltas_flat = deltas.reshape(T, -1)

    features = np.concatenate([coords_flat, deltas_flat], axis=-1)  # (50, 198)
    return features.astype(np.float32)


_worker_detector: Optional[UniversalPoseDetector] = None


def _init_worker():
    global _worker_detector
    try:
        _worker_detector = UniversalPoseDetector(verbose=False)
    except Exception as e:
        print(f"Worker process initialization warning: {e}", flush=True)
        _worker_detector = None


def _process_video_deep(args: Tuple[str, int, int, int, int]) -> Tuple[str, int, bool, int, int, float, List[np.ndarray], List[int], str]:
    """Worker task extracting 50-frame normalized coordinate sequences for deep learning."""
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

        raw_windows_coords = []
        raw_windows_val = []

        # Short video: resample/pad to exactly 50 frames
        if video_duration < window_duration_ms:
            resampled_coords = np.zeros((WINDOW_FRAMES, EXPECTED_LANDMARK_COUNT, 3), dtype=np.float32)
            resampled_val = np.zeros((WINDOW_FRAMES, EXPECTED_LANDMARK_COUNT), dtype=bool)

            orig_indices = np.linspace(0, len(timestamps) - 1, WINDOW_FRAMES)
            for i, idx_float in enumerate(orig_indices):
                idx_int = min(max(0, int(round(idx_float))), len(timestamps) - 1)
                resampled_coords[i] = coords[idx_int]
                resampled_val[i] = validity[idx_int]

            if float(np.mean(resampled_val)) >= 0.15:
                raw_windows_coords.append(resampled_coords)
                raw_windows_val.append(resampled_val)
        else:
            w_start = t_start
            while w_start + window_duration_ms <= t_end + 200:
                w_end = w_start + window_duration_ms
                mask = (timestamps >= w_start) & (timestamps <= w_end)

                if np.sum(mask) >= 20:
                    w_coords = coords[mask]
                    w_val = validity[mask]

                    # Interpolate or slice to exactly 50 frames
                    if len(w_coords) != WINDOW_FRAMES:
                        sub_coords = np.zeros((WINDOW_FRAMES, EXPECTED_LANDMARK_COUNT, 3), dtype=np.float32)
                        sub_val = np.zeros((WINDOW_FRAMES, EXPECTED_LANDMARK_COUNT), dtype=bool)
                        indices = np.linspace(0, len(w_coords) - 1, WINDOW_FRAMES)
                        for i, f_idx in enumerate(indices):
                            idx_int = min(max(0, int(round(f_idx))), len(w_coords) - 1)
                            sub_coords[i] = w_coords[idx_int]
                            sub_val[i] = w_val[idx_int]
                        w_coords, w_val = sub_coords, sub_val

                    if float(np.mean(w_val)) >= 0.15:
                        raw_windows_coords.append(w_coords)
                        raw_windows_val.append(w_val)

                w_start += stride_ms

        if not raw_windows_coords:
            return (v_path, label, True, len(timestamps), 0, elapsed, [], [], "")

        # Dynamic labeling for Deep Learning:
        # Avoid label contamination: only mark windows with genuine fall transitions as 1.
        video_X = []
        video_y = []

        if label == 0:
            for w_c, w_v in zip(raw_windows_coords, raw_windows_val):
                seq_features = normalize_window_pose_sequence(w_c, w_v)
                video_X.append(seq_features)
                video_y.append(0)
        else:
            fall_windows = []
            adl_windows = []

            for w_c, w_v in zip(raw_windows_coords, raw_windows_val):
                # Kinematic checks
                hip_y_sub = (w_c[:, LEFT_HIP, 1] + w_c[:, RIGHT_HIP, 1]) / 2.0
                sh_y_sub = (w_c[:, LEFT_SHOULDER, 1] + w_c[:, RIGHT_SHOULDER, 1]) / 2.0
                torso_dy = hip_y_sub - sh_y_sub
                torso_dx = ((w_c[:, LEFT_HIP, 0] + w_c[:, RIGHT_HIP, 0]) / 2.0) - ((w_c[:, LEFT_SHOULDER, 0] + w_c[:, RIGHT_SHOULDER, 0]) / 2.0)
                torso_angles = np.degrees(np.arctan2(np.abs(torso_dx), np.abs(torso_dy) + 1e-4))

                hip_delta = float(hip_y_sub[-1] - hip_y_sub[0])
                angle_range = float(np.ptp(torso_angles))
                angle_max = float(np.max(torso_angles))

                is_fall = (angle_max >= 50.0 and (angle_range >= 28.0 or hip_delta >= 0.08)) or (angle_max >= 65.0)
                is_upright = (angle_max < 35.0 and angle_range < 20.0 and hip_delta < 0.05)

                seq_features = normalize_window_pose_sequence(w_c, w_v)

                if is_fall:
                    fall_windows.append(seq_features)
                elif is_upright:
                    adl_windows.append(seq_features)

            if fall_windows:
                for fw in fall_windows:
                    video_X.append(fw)
                    video_y.append(1)
                for aw in adl_windows[:max(1, len(fall_windows))]:
                    video_X.append(aw)
                    video_y.append(0)
            else:
                # Fallback: take most dynamic window
                idx_best = int(np.argmax([np.ptp(w[:, LEFT_HIP, 1]) for w in raw_windows_coords]))
                seq_features = normalize_window_pose_sequence(raw_windows_coords[idx_best], raw_windows_val[idx_best])
                video_X.append(seq_features)
                video_y.append(1)

        return (v_path, label, True, len(timestamps), len(video_X), elapsed, video_X, video_y, "")
    except Exception as e:
        elapsed = time.time() - t0
        return (v_path, label, False, 0, 0, elapsed, [], [], str(e))


def build_deep_dataset(
    dataset_root: str,
    max_videos_per_class: int = 150,
    num_workers: Optional[int] = None,
    random_seed: int = 42,
    shuffle: bool = True,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Builds deep learning dataset with reproducible random video sampling."""
    # Ensure model is verified and downloaded in the main process before spawning workers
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
        is_not_fall = any(term in rel_path for term in not_fall_keywords) or any(term in fn for term in not_fall_keywords)
        is_fall = (not is_not_fall) and ("fall" in rel_path or "fall" in fn)

        if is_fall:
            fall_videos.append(v_path)
        else:
            normal_videos.append(v_path)

    print(f"Dataset pool: {len(fall_videos)} Fall videos, {len(normal_videos)} Normal videos.", flush=True)

    if shuffle:
        rng = random.Random(random_seed)
        rng.shuffle(fall_videos)
        rng.shuffle(normal_videos)
        print(f"Randomly shuffled dataset inputs across all subjects/folders with seed={random_seed}.", flush=True)

    selected_fall = fall_videos[:max_videos_per_class] if max_videos_per_class else fall_videos
    selected_normal = normal_videos[:max_videos_per_class] if max_videos_per_class else normal_videos
    selected_videos = [(p, 1) for p in selected_fall] + [(p, 0) for p in selected_normal]

    if shuffle:
        rng.shuffle(selected_videos)

    print(f"Selected {len(selected_videos)} videos ({len(selected_fall)} Fall, {len(selected_normal)} Normal) for parallel extraction.", flush=True)

    if num_workers is None:
        cpu_cnt = os.cpu_count() or 2
        num_workers = max(1, min(cpu_cnt, 8))

    window_duration_ms = 2500  # 2.5s
    stride_ms = 350            # 350ms stride
    target_fps = 20

    tasks = [
        (v_path, label, target_fps, window_duration_ms, stride_ms)
        for v_path, label in selected_videos
    ]

    X, y, video_ids = [], [], []
    start_time = time.time()
    total_videos = len(tasks)

    with ProcessPoolExecutor(max_workers=num_workers, initializer=_init_worker) as executor:
        futures = {executor.submit(_process_video_deep, task): task for task in tasks}

        for idx, future in enumerate(as_completed(futures), 1):
            v_path, label, success, n_frames, n_windows, elapsed, video_X, video_y, err_msg = future.result()
            v_name = os.path.basename(v_path)
            label_str = "FALL" if label == 1 else "NORMAL"

            if success and n_windows > 0:
                X.extend(video_X)
                y.extend(video_y)
                video_ids.extend([v_name] * len(video_X))
                print(
                    f"[{idx}/{total_videos}] Extracted ({label_str}) {v_name} "
                    f"({n_frames} frames, {n_windows} windows, {elapsed:.1f}s) | Total windows: {len(X)}",
                    flush=True,
                )
            elif success and n_windows == 0:
                print(f"[{idx}/{total_videos}] Skipped ({label_str}) {v_name} (0 valid windows, {elapsed:.1f}s)", flush=True)
            else:
                reason = err_msg or "too short or no pose detected"
                print(f"[{idx}/{total_videos}] Skipped ({label_str}) {v_name} ({reason}, {elapsed:.1f}s)", flush=True)

    total_time = time.time() - start_time
    print(f"\nCompleted parallel extraction in {total_time:.1f}s. Extracted {len(X)} sequence windows.", flush=True)
    return np.array(X, dtype=np.float32), np.array(y, dtype=np.int32), np.array(video_ids)


# ==============================================================================
# PyTorch Dataset & Deep Learning Architecture (TPAN)
# ==============================================================================

class FallPoseSequenceDataset(Dataset):
    """PyTorch Dataset with optional horizontal flip data augmentation."""

    def __init__(self, X: np.ndarray, y: np.ndarray, augment: bool = False):
        self.X = torch.tensor(X, dtype=torch.float32)  # (N, 50, 198)
        self.y = torch.tensor(y, dtype=torch.float32)  # (N,)
        self.augment = augment

    def __len__(self):
        return len(self.X)

    def __getitem__(self, idx):
        x = self.X[idx].clone()  # (50, 198)
        target = self.y[idx]

        # Horizontal flip augmentation during training
        if self.augment and random.random() > 0.5:
            # First 99 features are (x, y, z) * 33
            coords = x[:, :99].view(WINDOW_FRAMES, NUM_LANDMARKS, 3)
            deltas = x[:, 99:].view(WINDOW_FRAMES, NUM_LANDMARKS, 3)

            # Invert X coordinates
            coords[:, :, 0] = -coords[:, :, 0]
            deltas[:, :, 0] = -deltas[:, :, 0]

            # Swap left-right landmark pairs
            for j1, j2 in FLIP_JOINT_PAIRS:
                c_tmp = coords[:, j1].clone()
                coords[:, j1] = coords[:, j2]
                coords[:, j2] = c_tmp

                d_tmp = deltas[:, j1].clone()
                deltas[:, j1] = deltas[:, j2]
                deltas[:, j2] = d_tmp

            x = torch.cat([coords.view(WINDOW_FRAMES, 99), deltas.view(WINDOW_FRAMES, 99)], dim=-1)

        return x, target


class TemporalPoseAttentionNetwork(nn.Module):
    """Deep Learning Architecture: 1D-CNN + BiGRU + Self-Attention Pooling."""

    def __init__(self, in_features: int = 198, hidden_dim: int = 128, num_gru_layers: int = 2, dropout: float = 0.3):
        super().__init__()
        # 1. Temporal Convolutional Blocks
        self.conv1 = nn.Conv1d(in_features, hidden_dim, kernel_size=3, padding=1)
        self.bn1 = nn.BatchNorm1d(hidden_dim)
        self.relu = nn.ReLU()
        self.conv2 = nn.Conv1d(hidden_dim, hidden_dim, kernel_size=5, padding=2)
        self.bn2 = nn.BatchNorm1d(hidden_dim)

        # 2. Bidirectional GRU
        self.gru = nn.GRU(
            input_size=hidden_dim,
            hidden_size=hidden_dim // 2,
            num_layers=num_gru_layers,
            batch_first=True,
            bidirectional=True,
            dropout=dropout if num_gru_layers > 1 else 0.0,
        )

        # 3. Temporal Self-Attention Mechanism
        self.attention = nn.Sequential(
            nn.Linear(hidden_dim, 64),
            nn.Tanh(),
            nn.Linear(64, 1),
        )

        # 4. Classification Head
        self.classifier = nn.Sequential(
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, 64),
            nn.ReLU(),
            nn.Dropout(dropout / 2),
            nn.Linear(64, 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # x shape: (Batch, Time=50, Features=198)
        # Transpose for Conv1d: (Batch, Features=198, Time=50)
        x = x.transpose(1, 2)
        c = self.relu(self.bn1(self.conv1(x)))
        c = self.relu(self.bn2(self.conv2(c)))

        # Transpose back for GRU: (Batch, Time=50, hidden_dim=128)
        c = c.transpose(1, 2)
        gru_out, _ = self.gru(c)  # (Batch, 50, 128)

        # Self-Attention Weights
        attn_weights = self.attention(gru_out)  # (Batch, 50, 1)
        attn_scores = torch.softmax(attn_weights, dim=1)

        # Context vector: weighted sum over time steps
        context = torch.sum(gru_out * attn_scores, dim=1)  # (Batch, 128)

        # Output logits
        logits = self.classifier(context).squeeze(-1)  # (Batch,)
        return logits


def train_deep_model(
    model: nn.Module,
    train_loader: DataLoader,
    val_loader: DataLoader,
    device: torch.device,
    epochs: int = 35,
    pos_weight: float = 1.0,
) -> Tuple[nn.Module, float, np.ndarray, np.ndarray]:
    """Trains the model with AdamW, Cosine Annealing, and validation early checkpointing."""
    criterion = nn.BCEWithLogitsLoss(pos_weight=torch.tensor([pos_weight], device=device))
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs, eta_min=1e-5)

    best_auc = 0.0
    best_weights = None
    best_val_preds = None
    best_val_targets = None

    print(f"\nStarting Deep Learning Training on {device.type.upper()} ({epochs} epochs)...", flush=True)

    for epoch in range(1, epochs + 1):
        model.train()
        train_loss = 0.0

        for batch_x, batch_y in train_loader:
            batch_x, batch_y = batch_x.to(device), batch_y.to(device)
            optimizer.zero_grad()
            logits = model(batch_x)
            loss = criterion(logits, batch_y)
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), max_norm=2.0)
            optimizer.step()
            train_loss += loss.item() * len(batch_y)

        train_loss /= len(train_loader.dataset)
        scheduler.step()

        # Validation evaluation
        model.eval()
        val_loss = 0.0
        val_probs_list, val_targets_list = [], []

        with torch.no_grad():
            for batch_x, batch_y in val_loader:
                batch_x, batch_y = batch_x.to(device), batch_y.to(device)
                logits = model(batch_x)
                loss = criterion(logits, batch_y)
                val_loss += loss.item() * len(batch_y)
                probs = torch.sigmoid(logits).cpu().numpy()
                val_probs_list.extend(probs)
                val_targets_list.extend(batch_y.cpu().numpy())

        val_loss /= len(val_loader.dataset)
        val_probs = np.array(val_probs_list)
        val_targets = np.array(val_targets_list)

        try:
            val_auc = roc_auc_score(val_targets, val_probs)
        except Exception:
            val_auc = 0.5

        if val_auc > best_auc:
            best_auc = val_auc
            best_weights = model.state_dict().copy()
            best_val_preds = val_probs
            best_val_targets = val_targets

        if epoch % 5 == 0 or epoch == epochs:
            lr_cur = scheduler.get_last_lr()[0]
            print(
                f"Epoch [{epoch:02d}/{epochs:02d}] Train Loss: {train_loss:.4f} | "
                f"Val Loss: {val_loss:.4f} | Val ROC-AUC: {val_auc:.4f} (Best: {best_auc:.4f}) | lr: {lr_cur:.2e}",
                flush=True,
            )

    if best_weights is not None:
        model.load_state_dict(best_weights)

    return model, best_auc, best_val_preds, best_val_targets


def export_onnx_bundle(model: nn.Module, output_dir: Path, best_thresh: float, val_auc: float, best_f1: float):
    """Exports model to universal ONNX format and packages ZIP artifact bundle."""
    model.eval()
    dummy_input = torch.randn(1, WINDOW_FRAMES, INPUT_FEATURES, dtype=torch.float32, device="cpu")

    onnx_file = output_dir / "model.onnx"
    pth_file = output_dir / "fall_detection_deep.pth"
    meta_file = output_dir / "metadata.json"

    # Save PyTorch state
    torch.save(model.state_dict(), pth_file)

    # Export ONNX
    try:
        import onnx
        torch.onnx.export(
            model.to("cpu"),
            dummy_input,
            str(onnx_file),
            input_names=["pose_sequence"],
            output_names=["fall_logit"],
            dynamic_axes={"pose_sequence": {0: "batch_size"}, "fall_logit": {0: "batch_size"}},
            opset_version=14,
        )
        print(f"ONNX model exported successfully to {onnx_file}", flush=True)
    except Exception as e:
        print(f"ONNX export warning: {e}. PyTorch .pth bundle will still be created.", flush=True)

    metadata = {
        "model_name": "temporal_pose_attention_network",
        "model_version": "2.0.0-deep-kaggle",
        "architecture": "1D-CNN + BiGRU + Self-Attention",
        "input_shape": [1, WINDOW_FRAMES, INPUT_FEATURES],
        "input_features": INPUT_FEATURES,
        "window_frames": WINDOW_FRAMES,
        "target_fps": 20,
        "window_duration_s": 2.5,
        "optimal_threshold": round(best_thresh, 4),
        "label_mapping": {"normal": 0, "fall": 1},
        "preprocessing_config": {
            "normalization": "hip_centered_torso_scaled",
            "include_velocity_deltas": True,
        },
        "validation_metrics": {
            "roc_auc": round(val_auc, 4),
            "best_f1": round(best_f1, 4),
            "threshold": round(best_thresh, 4),
        },
    }

    with meta_file.open("w", encoding="utf-8") as f:
        json.dump(metadata, f, indent=2)

    zip_path = "/kaggle/working/fall_detection_deep_model.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zipf:
        if onnx_file.exists():
            zipf.write(onnx_file, arcname="model.onnx")
        zipf.write(pth_file, arcname="fall_detection_deep.pth")
        zipf.write(meta_file, arcname="metadata.json")

    print(f"\n============================================================", flush=True)
    print(f" SUCCESS! Deep Learning artifact bundle: {zip_path}", flush=True)
    print(f"Download 'fall_detection_deep_model.zip' from Output pane.", flush=True)
    print(f"============================================================", flush=True)


def main():
    print("=" * 65, flush=True)
    print("ELDERLY CARE — DEEP LEARNING (TPAN) FALL DETECTION TRAINING", flush=True)
    print("=" * 65, flush=True)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Using Compute Device: {device.type.upper()}", flush=True)
    if device.type == "cuda":
        print(f"Device Name: {torch.cuda.get_device_name(0)}", flush=True)

    dataset_root = None
    input_dir = Path("/kaggle/input")
    if input_dir.exists():
        fall_dirs = list(input_dir.glob("*fall*")) + list(input_dir.glob("*"))
        if fall_dirs:
            dataset_root = str(fall_dirs[0])

    if not dataset_root or not os.path.exists(dataset_root):
        dataset_root = "."

    num_workers = int(os.environ["NUM_WORKERS"]) if os.environ.get("NUM_WORKERS") else None
    random_seed = int(os.environ["RANDOM_SEED"]) if os.environ.get("RANDOM_SEED") else 42
    max_videos = int(os.environ["MAX_VIDEOS"]) if os.environ.get("MAX_VIDEOS") else 250

    print(f"\nDataset directory: {dataset_root}", flush=True)
    print("--- Step 1: Parallel Pose Extraction & Coordinate Normalization ---", flush=True)
    X, y, video_ids = build_deep_dataset(
        dataset_root,
        max_videos_per_class=max_videos,
        num_workers=num_workers,
        random_seed=random_seed,
        shuffle=True,
    )

    if len(X) < 10:
        print("ERROR: Too few sequence windows extracted (< 10).", flush=True)
        return

    n_falls = int(np.sum(y == 1))
    n_normal = int(np.sum(y == 0))
    print(f"\nDataset Extracted: {len(X)} windows (Falls: {n_falls}, Normal: {n_normal})", flush=True)
    pos_weight = float(n_normal) / max(1.0, float(n_falls))

    # Video-grouped split
    unique_vids = len(np.unique(video_ids))
    if unique_vids >= 5:
        gss = GroupShuffleSplit(n_splits=1, test_size=0.20, random_state=random_seed)
        train_idx, val_idx = next(gss.split(X, y, groups=video_ids))
        X_train, X_val = X[train_idx], X[val_idx]
        y_train, y_val = y[train_idx], y[val_idx]
        print(f"Grouped Split (by video): {len(X_train)} train windows | {len(X_val)} val windows", flush=True)
    else:
        from sklearn.model_selection import train_test_split
        X_train, X_val, y_train, y_val = train_test_split(X, y, test_size=0.20, random_state=random_seed, stratify=y)

    train_dataset = FallPoseSequenceDataset(X_train, y_train, augment=True)
    val_dataset = FallPoseSequenceDataset(X_val, y_val, augment=False)

    batch_size = 32
    train_loader = DataLoader(train_dataset, batch_size=batch_size, shuffle=True, drop_last=True)
    val_loader = DataLoader(val_dataset, batch_size=batch_size, shuffle=False)

    print("\n--- Step 2: Training Temporal Pose Attention Network (TPAN) ---", flush=True)
    model = TemporalPoseAttentionNetwork(
        in_features=INPUT_FEATURES,
        hidden_dim=128,
        num_gru_layers=2,
        dropout=0.3,
    ).to(device)

    epochs = int(os.environ.get("EPOCHS", "35"))
    trained_model, val_auc, val_probs, val_targets = train_deep_model(
        model, train_loader, val_loader, device, epochs=epochs, pos_weight=pos_weight
    )

    print(f"\nFinal Best Validation ROC-AUC: {val_auc:.4f}", flush=True)

    # Threshold calibration
    thresholds = np.linspace(0.20, 0.80, 61)
    best_thresh = 0.50
    best_f1 = 0.0

    for th in thresholds:
        preds = (val_probs >= th).astype(int)
        f1 = f1_score(val_targets, preds, zero_division=0)
        if f1 > best_f1:
            best_f1 = f1
            best_thresh = round(float(th), 2)

    print(f"Calibrated Optimal Threshold: {best_thresh} (Validation F1: {best_f1:.4f})", flush=True)
    val_preds = (val_probs >= best_thresh).astype(int)
    print("\nClassification Report at Optimal Threshold:", flush=True)
    print(classification_report(val_targets, val_preds, target_names=["Normal", "Fall"]), flush=True)

    output_dir = Path("/kaggle/working/fall_detection_deep_model")
    output_dir.mkdir(parents=True, exist_ok=True)
    export_onnx_bundle(trained_model, output_dir, best_thresh, val_auc, best_f1)


if __name__ == "__main__":
    main()
