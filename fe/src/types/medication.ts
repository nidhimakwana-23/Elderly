export type MedicineStatus = 'Pending' | 'Taken' | 'Not Taken' | 'Skipped' | 'Missed';
export type MedicinePeriod = 'Morning' | 'Afternoon' | 'Evening' | 'Night';
export type MedicineInputMethod = 'MANUAL' | 'VOICE';
export type VoiceAdherenceIntent =
  | 'MEDICINE_TAKEN'
  | 'MEDICINE_NOT_TAKEN'
  | 'MEDICINE_PENDING'
  | 'MEDICINE_UNCERTAIN'
  | 'UNCLEAR';

export interface MedicineLog {
  id: string;
  medicineId: string;
  elderlyId: string;
  medicineName: string;
  dosage: string;
  scheduledDate: string; // YYYY-MM-DD
  scheduledTime: string; // HH:MM AM/PM
  takenTime: string | null;
  status: MedicineStatus;
  skippedReason?: string;
  period?: MedicinePeriod;
  remarks?: string;
  inputMethod?: MedicineInputMethod;
  recognizedText?: string;
  confirmationTimestamp?: string | null;
  detectedIntent?: VoiceAdherenceIntent;
  voiceLanguage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceCandidateMedicine {
  logId: string;
  medicineId: string;
  medicineName: string;
  dosage: string;
  scheduledTime: string;
  period?: MedicinePeriod;
  status: MedicineStatus;
}

export type VoiceAdherenceOutcome =
  | 'UPDATED'
  | 'NEEDS_CLARIFICATION'
  | 'UNCLEAR_SPEECH'
  | 'ALREADY_CONFIRMED'
  | 'NO_MEDICINES_SCHEDULED'
  | 'MEDICINE_NOT_FOUND';

export interface VoiceAdherenceResponse {
  outcome: VoiceAdherenceOutcome;
  intent: VoiceAdherenceIntent;
  confidence: number;
  updated: boolean;
  duplicatePrevented: boolean;
  recognizedText: string;
  message: string;
  safetyReason?: string;
  log?: MedicineLog;
  candidates?: VoiceCandidateMedicine[];
}

export interface MedicineReportDaily {
  medicineName: string;
  status: MedicineStatus;
  scheduledTime: string;
  takenTime: string | null;
}

export interface MedicineReportSummary {
  elderlyName: string;
  totalMedicines: number;
  taken: number;
  missed: number;
  pending: number;
  adherence: string;
  today: MedicineReportDaily[];
}
