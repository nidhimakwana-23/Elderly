import axiosInstance from '../lib/axios';
import type {
  MedicineLog,
  MedicineReportSummary,
  MedicineStatus,
  VoiceAdherenceResponse,
} from '../types/medication';

const LOGS_BASE = '/medicine-logs';
const REPORT_BASE = '/medicine-report';

// ── Logs ─────────────────────────────────────────────────────────────────────

export interface GetLogsResponse {
  logs: MedicineLog[];
}

export async function getMedicineLogs(
  elderlyId: string,
  date?: string,
  sync?: boolean,
): Promise<GetLogsResponse> {
  const params: Record<string, string> = {};
  if (date) params.date = date;
  if (sync) params.sync = 'true';

  const res = await axiosInstance.get<GetLogsResponse>(`${LOGS_BASE}/${elderlyId}`, {
    params: Object.keys(params).length > 0 ? params : undefined,
  });
  return res.data;
}

export interface UpdateLogStatusPayload {
  status: MedicineStatus;
  skippedReason?: string;
  takenTime?: string;
  inputMethod?: 'MANUAL' | 'VOICE';
}

export interface UpdateLogStatusResponse {
  message: string;
  log: MedicineLog;
}

export async function updateLogStatus(
  logId: string,
  payload: UpdateLogStatusPayload,
): Promise<UpdateLogStatusResponse> {
  const res = await axiosInstance.patch<UpdateLogStatusResponse>(
    `${LOGS_BASE}/${logId}/status`,
    payload,
  );
  return res.data;
}

export interface ProcessVoiceAdherencePayload {
  patientId?: string;
  recognizedText: string;
  language?: string;
  scheduledDate?: string;
  speechConfidence?: number;
  selectedLogId?: string;
  pendingIntent?: 'MEDICINE_TAKEN' | 'MEDICINE_NOT_TAKEN' | 'MEDICINE_PENDING';
  candidateLogIds?: string[];
}

export async function processVoiceAdherence(
  payload: ProcessVoiceAdherencePayload,
): Promise<VoiceAdherenceResponse> {
  const res = await axiosInstance.post<VoiceAdherenceResponse>(
    `${LOGS_BASE}/voice`,
    payload,
  );
  return res.data;
}

// ── Reports ──────────────────────────────────────────────────────────────────

export async function getMonthlyReport(elderlyId: string): Promise<MedicineReportSummary> {
  const res = await axiosInstance.get<MedicineReportSummary>(
    `${REPORT_BASE}/${elderlyId}/monthly`,
  );
  return res.data;
}

export async function getDailyReport(elderlyId: string): Promise<MedicineReportSummary> {
  const res = await axiosInstance.get<MedicineReportSummary>(
    `${REPORT_BASE}/${elderlyId}/daily`,
  );
  return res.data;
}

export async function getWeeklyReport(elderlyId: string): Promise<MedicineReportSummary> {
  const res = await axiosInstance.get<MedicineReportSummary>(
    `${REPORT_BASE}/${elderlyId}/weekly`,
  );
  return res.data;
}
