# Elderly Care — Guide: Deploying the Kaggle-Trained Fall Detection Model

This guide explains how to replace the baseline fall detection model with your newly trained model (`fall_detection_model.zip` downloaded from Kaggle) into the Elderly Care application.

---

## 1. Overview of the Artifacts

Your downloaded `fall_detection_model.zip` contains two essential files:

1. **`model.joblib`**: The trained Scikit-Learn pipeline (Median Imputer + Standard Scaler + Random Forest Classifier).
2. **`metadata.json`**: Model configuration, including calibrated `optimal_threshold`, 21 feature names, and validation metrics (`1.1.0-kaggle`).

---

## 2. Target Destination Directory

The model files must be placed in:
```text
ml/fall-detection/models/random_forest_baseline/
```
Full path on your machine:
`ml/fall-detection/models/random_forest_baseline/`

---

## 3. Step-by-Step Deployment Instructions

### Step 1: Backup Existing Baseline Model (Optional)

Before overwriting, you can optionally back up the existing files:
```bash
cd "ml/fall-detection/models/random_forest_baseline"
mkdir -p backup_v1_0_0
cp model.joblib metadata.json backup_v1_0_0/
```

---

### Step 2: Extract & Replace Model Files

#### On Linux / macOS:
```bash
# Assuming fall_detection_model.zip is in your Downloads folder:
unzip -o ~/Downloads/fall_detection_model.zip -d "ml/fall-detection/models/random_forest_baseline/"
```

#### On Windows (PowerShell):
```powershell
# Assuming fall_detection_model.zip is in your Downloads folder:
Expand-Archive -Path "$HOME\Downloads\fall_detection_model.zip" -DestinationPath "ml\fall-detection\models\random_forest_baseline" -Force
```

#### Verification:
Check that both files exist and have recent timestamps:
```bash
ls -la ml/fall-detection/models/random_forest_baseline/
```
You should see:
- `model.joblib`
- `metadata.json`

---

### Step 3: Restart the ML FastAPI Inference Service

If your Python ML service is currently running, restart it to load the new weights:

#### On Linux / macOS:
```bash
cd "ml/fall-detection"
source .venv/bin/activate
uvicorn service.app:app --host 0.0.0.0 --port 8000 --reload
```

#### On Windows:
```cmd
cd ml\fall-detection
.venv\Scripts\activate
uvicorn service.app:app --host 0.0.0.0 --port 8000 --reload
```

---

### Step 4: Verify the New Model is Active

In a new terminal, check the health endpoint:

```bash
curl http://localhost:8000/health
```

**Expected Response**:
```json
{
  "status": "healthy",
  "model_loaded": true,
  "model_version": "1.1.0-kaggle",
  "pipeline_name": "fall-detection-kaggle-trained",
  "optimal_threshold": 0.45
}
```
*(Note: `optimal_threshold` will match the exact calibrated number from your Kaggle training run).*

---

### Step 5: Run Automated Tests

Run the test suite to ensure the new model satisfies all contract requirements:

```bash
cd "ml/fall-detection"
pytest tests/ -v
```
All 36 tests (inference, schemas, feature extraction, edge cases) should pass cleanly.

---

### Step 6: Test in the Browser Application

1. Ensure the Node backend and Vite frontend are running:
   - Backend: `npm run dev` (in `backend/`, port 5000)
   - Frontend: `npm run dev` (in `fe/`, port 5173)
2. Open your browser to the **Fall Detection Demo Page**:
   `http://localhost:5173/fall-detection`
3. Click **Start Detection** and allow camera access.
4. Verify:
   - The FPS counter and landmark indicators render smoothly.
   - Normal walking, standing, and sitting maintain **Normal** status without false triggers.
   - Sudden downward movement / lying horizontally activates the **Fall Detected** confirmation dialogue.

---

## 4. Rollback Plan

If you ever wish to restore the previous baseline:
```bash
cp ml/fall-detection/models/random_forest_baseline/backup_v1_0_0/* ml/fall-detection/models/random_forest_baseline/
```
Then restart `uvicorn`.
