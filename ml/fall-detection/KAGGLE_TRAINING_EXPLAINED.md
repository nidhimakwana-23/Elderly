# Elderly Care — Kaggle Fall Detection Model Training Pipeline

This document explains the design, architecture, and step-by-step logic of the training script executed in the Kaggle environment ([train_kaggle.py](file:///home/darshan.gupta/Work%20stuff/Personal%20Projects/Elderly/ml/fall-detection/scripts/train_kaggle.py)) against the `payutch/fall-video-dataset`.

---

## 1. Executive Summary

The Kaggle training pipeline trains a high-accuracy, production-ready fall detection classifier on real-world video recordings. It extracts human body kinematics using Google MediaPipe Pose, computes 21 temporal-geometric features across rolling windows, trains a balanced Random Forest pipeline, and calibrates an optimal operating threshold.

The resulting bundle (`fall_detection_model.zip` containing `model.joblib` and `metadata.json`) is 100% contract-compatible with the Elderly application's FastAPI inference service.

```mermaid
flowchart TD
    A["Kaggle Video Dataset (payutch/fall-video-dataset)"] --> B["Multi-Core Parallel Video Loader"]
    B --> C["MediaPipe Tasks Vision API (PoseLandmarker)"]
    C --> D["33 Body Landmarks per Sampled Frame"]
    D --> E["Adaptive Temporal Windowing (2.5s / 20 Hz)"]
    E --> F["21 Geometric & Kinematic Features"]
    F --> G["Stratified 80/20 Train-Val Split"]
    G --> H["Pipeline: Median Imputer + Scaler + Balanced RF"]
    H --> I["Validation Threshold Calibration (F1 Optimization)"]
    I --> J["Artifact Packaging: model.joblib + metadata.json"]
    J --> K["fall_detection_model.zip"]
```

---

## 2. Step-by-Step Pipeline Walkthrough

### Step 1: Runtime & Python 3.13 Environment Isolation
* **The Challenge**: Kaggle's image runs Python 3.13. Older MediaPipe versions (`< 0.10.30`) do not exist for Python 3.13. In modern MediaPipe (`>= 0.10.30`), the legacy `mp.solutions.pose` API was removed in favor of the **MediaPipe Tasks Vision API**. Furthermore, MediaPipe's audio module contained an internal bug (`del audio_classifier`) and tried to import TensorFlow documentation decorators.
* **The Solution**:
  1. `sys.modules["tensorflow"] = None`: Instantly intercepts and bypasses heavy TensorFlow loading cleanly.
  2. Stubbing unused audio/text modules: Creates dummy modules for `mediapipe.tasks.python.audio` and `text`, completely avoiding the internal MediaPipe bug.
  3. **Universal Pose Detector**: Uses `mediapipe.tasks.python.vision.PoseLandmarker` backed by Google's official `pose_landmarker_lite.task` model (~9MB), downloaded once and shared across worker processes.

### Step 2: Accurate Binary Dataset Labeling
* Real-world datasets organize folders into categories like `Fall/`, `Falls/`, `No_Fall/`, `No-Fall/`, and `ADL/` (Activities of Daily Living).
* The script isolates the relative path (`os.path.relpath`) and file name to prevent the parent directory name (`fall-video-dataset`) from falsely marking non-fall videos as falls.
* Negative indicators (`no_fall`, `no-fall`, `nofall`, `adl`, `normal`, `walk`, `sit`, `stand`) are evaluated first. If no negative keywords exist and `fall` is present, it is labeled **`1 (Fall)`**; otherwise it is labeled **`0 (Normal)`**.
* Classes are capped symmetrically at `max_videos_per_class=150` for balanced learning.

### Step 3: MediaPipe Pose Landmark Extraction
* Each video is opened with OpenCV `cv2.VideoCapture` and sampled at target 20 FPS.
* For each frame, MediaPipe Tasks extracts **33 normalized 3D landmarks** ($x, y, z \in [0, 1]$):
  - Torso: Left/Right Shoulders (11, 12) & Left/Right Hips (23, 24)
  - Arms: Elbows (13, 14) & Wrists (15, 16)
  - Legs: Knees (25, 26) & Ankles (27, 28)
  - Head: Nose (0)
* Each landmark is verified for finite coordinates and visibility score ($\ge 0.15$).

### Step 4: Adaptive Temporal Windowing
The production inference engine expects a **2.5-second window at 20 Hz** (50 frames). In video datasets, clips vary in length:
1. **Short Clips (1.0s to 2.4s)**: Often, the entire clip depicts a single fall action. Instead of discarding short clips, the script linearly resamples the landmark sequence to exactly 50 frames (2.5s), preserving the full trajectory and kinematic profile.
2. **Standard/Long Clips ($\ge 2.5s$)**: The script slides a 2.5-second window forward with a dense **350ms stride**, creating overlapping windows that provide rich temporal coverage.

### Step 5: 21 Geometric & Kinematic Features
For each 2.5-second window, 21 specialized features are extracted:

| Feature Name | Category | Description |
| :--- | :--- | :--- |
| `torso_angle_mean` | Geometry | Average tilt angle of the torso vector from vertical ($0^\circ = \text{upright}, 90^\circ = \text{horizontal}$) |
| `torso_angle_max` | Geometry | Peak torso angle reached in the window |
| `torso_angle_min` | Geometry | Minimum torso angle |
| `torso_angle_range` | Geometry | Angular displacement ($max - min$) |
| `aspect_ratio_mean` | Geometry | Average bounding box width-to-height ratio ($W / H$) |
| `aspect_ratio_max` | Geometry | Maximum bounding box aspect ratio (widens drastically when lying down) |
| `aspect_ratio_min` | Geometry | Minimum bounding box aspect ratio |
| `hip_y_mean` | Geometry | Average vertical position of the hips in normalized camera frame ($1.0 = \text{bottom}$) |
| `hip_y_max` | Geometry | Maximum downward hip descent |
| `horizontal_duration_ratio` | Temporal | Percentage of time the torso remains tilted $> 60^\circ$ |
| `torso_length_mean` | Geometry | Normalization scale factor for person height |
| `torso_angle_max_rate` | Kinematics | Peak angular velocity of the torso ($\text{deg/s}$) |
| `hip_y_delta` | Kinematics | Net downward hip displacement ($y_{end} - y_{start}$) |
| `hip_max_downward_velocity` | Kinematics | Peak downward vertical velocity ($dy/dt$) |
| `hip_vertical_acceleration` | Kinematics | Peak downward vertical acceleration ($d^2y/dt^2$) during impact |
| `aspect_ratio_delta` | Kinematics | Change in body bounding ratio ($AR_{end} - AR_{start}$) |
| `post_drop_stability` | Kinematics | Average hip motion in the final third of the window (lying still vs walking away) |
| `motion_energy_total` | Kinematics | Sum of squared displacement across shoulders and hips |
| `mean_landmark_visibility` | Quality | Average confidence score of body landmarks |
| `valid_landmark_fraction` | Quality | Percentage of key landmarks meeting visibility criteria |
| `low_quality_frame_count` | Quality | Number of occluded/noisy frames in the window |

### Step 6: Multi-Core Parallel Processing
* Extraction runs across multiple CPU cores using Python's `ProcessPoolExecutor`.
* Each worker process initializes an isolated `UniversalPoseDetector`, processing video tasks concurrently and reporting progress in real-time.

### Step 7: Model Training & Threshold Calibration
* **Pipeline Architecture**:
  1. `SimpleImputer(strategy="median")`: Robust handling of any missing coordinates.
  2. `StandardScaler()`: Zero-mean, unit-variance feature standardization.
  3. `RandomForestClassifier(n_estimators=150, max_depth=10, class_weight="balanced")`: Handles non-linear decision boundaries with protection against class imbalance.
* **Stratified Split**: 80% training, 20% validation.
* **Threshold Calibration**: Scans thresholds from $0.20$ to $0.80$ to find the optimal decision cutoff that maximizes the **F1-score** on the validation set, balancing high sensitivity (catching true falls) with low false alarms.

### Step 8: Artifact Packaging
The script generates:
1. `model.joblib`: The complete scikit-learn pipeline (imputer + scaler + random forest).
2. `metadata.json`: Full model contract (feature names, version, optimal threshold, preprocessing and windowing configs).
3. `fall_detection_model.zip`: Compressed archive ready for 1-click download from Kaggle.
