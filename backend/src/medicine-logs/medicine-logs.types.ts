import { z } from 'zod';

export const MEDICINE_LOG_STATUSES = ['Pending', 'Taken', 'Not Taken', 'Skipped', 'Missed'] as const;
export type MedicineLogStatus = (typeof MEDICINE_LOG_STATUSES)[number];

export const INPUT_METHODS = ['MANUAL', 'VOICE'] as const;
export type MedicineInputMethod = (typeof INPUT_METHODS)[number];

export const VOICE_INTENTS = [
  'MEDICINE_TAKEN',
  'MEDICINE_NOT_TAKEN',
  'MEDICINE_PENDING',
  'MEDICINE_UNCERTAIN',
  'UNCLEAR',
] as const;
export type VoiceAdherenceIntent = (typeof VOICE_INTENTS)[number];

export interface MedicineLog {
  id: string;
  medicineId: string;
  elderlyId: string;
  medicineName: string;
  dosage: string;
  scheduledDate: string;
  scheduledTime: string;
  takenTime: string | null;
  status: MedicineLogStatus;
  skippedReason?: string;
  period?: 'Morning' | 'Afternoon' | 'Evening' | 'Night';
  remarks?: string;
  inputMethod?: MedicineInputMethod;
  recognizedText?: string;
  confirmationTimestamp?: string | null;
  detectedIntent?: VoiceAdherenceIntent;
  voiceLanguage?: string;
  createdAt: string;
  updatedAt: string;
  /** ISO datetime set when the log is soft-deleted; absent on active records. */
  deleted_at?: string;
}

export type CreateMedicineLogDto = Omit<MedicineLog, 'id' | 'createdAt' | 'updatedAt' | 'takenTime'> & {
  takenTime?: string | null;
};

export interface MedicineReportDaily {
  medicineName: string;
  status: MedicineLogStatus;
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

export const VoiceAdherenceRequestSchema = z.object({
  patientId: z.string().min(1).optional(),
  recognizedText: z.string().max(1000),
  language: z.string().min(2).max(20).optional(),
  scheduledDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'scheduledDate must be YYYY-MM-DD')
    .optional(),
  speechConfidence: z.number().min(0).max(1).optional(),
  selectedLogId: z.string().min(1).optional(),
  pendingIntent: z.enum(['MEDICINE_TAKEN', 'MEDICINE_NOT_TAKEN', 'MEDICINE_PENDING']).optional(),
  candidateLogIds: z.array(z.string().min(1)).optional(),
});

export type VoiceAdherenceRequest = z.infer<typeof VoiceAdherenceRequestSchema>;

export type VoiceAdherenceOutcome =
  | 'UPDATED'
  | 'NEEDS_CLARIFICATION'
  | 'UNCLEAR_SPEECH'
  | 'ALREADY_CONFIRMED'
  | 'NO_MEDICINES_SCHEDULED'
  | 'MEDICINE_NOT_FOUND';

export interface VoiceCandidateMedicine {
  logId: string;
  medicineId: string;
  medicineName: string;
  dosage: string;
  scheduledTime: string;
  period?: 'Morning' | 'Afternoon' | 'Evening' | 'Night';
  status: MedicineLogStatus;
}

export interface VoiceAdherenceResult {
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

