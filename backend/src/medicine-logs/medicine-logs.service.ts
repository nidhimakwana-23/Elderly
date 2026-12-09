import { randomUUID } from 'crypto';
import type { IMedicineLogsRepository } from '../db/medicine-logs.repository';
import type { IMedicineRepository } from '../db/medicine.repository';
import type {
  CreateMedicineLogDto,
  MedicineInputMethod,
  MedicineLog,
  MedicineLogStatus,
  MedicineReportSummary,
  VoiceAdherenceIntent,
} from './medicine-logs.types';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export interface UpdateLogStatusOptions {
  skippedReason?: string;
  takenTime?: string;
  confirmationTimestamp?: string | null;
  inputMethod?: MedicineInputMethod;
  recognizedText?: string;
  detectedIntent?: VoiceAdherenceIntent;
  voiceLanguage?: string;
}

function inferPeriodFromTime(timeStr: string): 'Morning' | 'Afternoon' | 'Evening' | 'Night' {
  const trimmed = timeStr.trim();
  const upper = trimmed.toUpperCase();
  const match = /^(\d{1,2}):(\d{2})/.exec(trimmed);
  let hour = match ? parseInt(match[1] ?? '8', 10) : 8;
  if (upper.includes('PM') && hour < 12) hour += 12;
  if (upper.includes('AM') && hour === 12) hour = 0;

  if (hour >= 5 && hour < 12) return 'Morning';
  if (hour >= 12 && hour < 17) return 'Afternoon';
  if (hour >= 17 && hour < 21) return 'Evening';
  return 'Night';
}

function inferTimeFromTimingLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('breakfast') || lower.includes('morning')) return '08:00 AM';
  if (lower.includes('lunch') || lower.includes('afternoon')) return '01:00 PM';
  if (lower.includes('evening')) return '06:00 PM';
  if (lower.includes('dinner') || lower.includes('night') || lower.includes('sleep')) return '09:00 PM';
  return '09:00 AM';
}

function formatScheduledTime(timeStr: string): string {
  const trimmed = timeStr.trim();
  if (/am|pm/i.test(trimmed)) return trimmed;
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return trimmed;
  let hour = parseInt(match[1] ?? '8', 10);
  const minute = match[2] ?? '00';
  const suffix = hour >= 12 ? 'PM' : 'AM';
  if (hour === 0) hour = 12;
  else if (hour > 12) hour -= 12;
  return `${String(hour).padStart(2, '0')}:${minute} ${suffix}`;
}

export class MedicineLogsService {
  constructor(
    private readonly medicineLogsRepository: IMedicineLogsRepository,
    private readonly medicineRepository?: IMedicineRepository,
  ) {}

  async logMedicine(data: CreateMedicineLogDto): Promise<MedicineLog> {
    if (!data.medicineId || !data.elderlyId || !data.medicineName || !data.scheduledDate || !data.scheduledTime || !data.status) {
      throw new ValidationError('Missing required fields for medicine log.');
    }

    const log: MedicineLog = {
      id: randomUUID(),
      ...data,
      takenTime: data.takenTime || null,
      inputMethod: data.inputMethod ?? 'MANUAL',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    return this.medicineLogsRepository.create(log);
  }

  async updateLogStatus(
    id: string,
    status: MedicineLogStatus,
    skippedReason?: string,
    takenTime?: string,
    options?: UpdateLogStatusOptions,
  ): Promise<MedicineLog> {
    const existing = await this.medicineLogsRepository.findById(id);
    if (!existing) {
      throw new ValidationError('Medicine log not found');
    }

    const updateData: Partial<MedicineLog> = { status };
    if (status === 'Taken') {
      updateData.takenTime =
        takenTime ||
        new Date().toLocaleTimeString('en-US', { hour12: true, hour: '2-digit', minute: '2-digit' });
      updateData.confirmationTimestamp =
        options?.confirmationTimestamp !== undefined
          ? options.confirmationTimestamp
          : new Date().toISOString();
    } else if (status === 'Pending' || status === 'Not Taken') {
      updateData.takenTime = null;
      updateData.confirmationTimestamp =
        options?.confirmationTimestamp !== undefined ? options.confirmationTimestamp : null;
    } else if (status === 'Skipped') {
      updateData.takenTime = null;
      if (skippedReason !== undefined) {
        updateData.skippedReason = skippedReason;
      }
    }

    if (options?.inputMethod !== undefined) {
      updateData.inputMethod = options.inputMethod;
    }
    if (options?.recognizedText !== undefined) {
      updateData.recognizedText = options.recognizedText;
    }
    if (options?.detectedIntent !== undefined) {
      updateData.detectedIntent = options.detectedIntent;
    }
    if (options?.voiceLanguage !== undefined) {
      updateData.voiceLanguage = options.voiceLanguage;
    }

    const updated = await this.medicineLogsRepository.update(id, updateData);
    if (!updated) {
      throw new ValidationError('Failed to update medicine log');
    }
    return updated;
  }

  /**
   * Ensures today's scheduled doses from active Medicine records have corresponding
   * MedicineLog records without creating duplicates for any existing dose.
   */
  async syncScheduleLogsForDate(elderlyId: string, date: string): Promise<MedicineLog[]> {
    const existingLogs = await this.getMedicineHistory(elderlyId, date);
    if (!this.medicineRepository) {
      return existingLogs;
    }

    const medicines = await this.medicineRepository.findAll(elderlyId);
    const activeForDate = medicines.filter((med) => {
      if (med.status !== 'Active') return false;
      const startDate = med.start_date ? med.start_date.slice(0, 10) : '';
      const endDate = med.end_date ? med.end_date.slice(0, 10) : '';
      if (startDate && date < startDate) return false;
      if (endDate && date > endDate) return false;
      return true;
    });

    const createdLogs: MedicineLog[] = [];
    const seenKeys = new Set(
      existingLogs.map(
        (l) => `${l.medicineId}|${l.scheduledDate}|${l.scheduledTime.toLowerCase()}`,
      ),
    );
    const loggedMedicineIds = new Set(existingLogs.map((l) => l.medicineId));

    for (const med of activeForDate) {
      // If logs for this medicine already exist on this date (e.g. seeded with 08:00 vs 08:00 AM),
      // don't duplicate them.
      if (loggedMedicineIds.has(med.id)) {
        continue;
      }

      const rawSlots =
        med.reminder_times && med.reminder_times.length > 0
          ? med.reminder_times
          : med.timing && med.timing.length > 0
          ? med.timing.map(inferTimeFromTimingLabel)
          : ['09:00 AM'];

      for (const rawSlot of rawSlots) {
        const scheduledTime = formatScheduledTime(rawSlot);
        const dedupKey = `${med.id}|${date}|${scheduledTime.toLowerCase()}`;
        if (seenKeys.has(dedupKey)) {
          continue;
        }
        seenKeys.add(dedupKey);

        const nowIso = new Date().toISOString();
        const created = await this.medicineLogsRepository.create({
          id: randomUUID(),
          medicineId: med.id,
          elderlyId,
          medicineName: med.medicine_name,
          dosage: med.dosage,
          scheduledDate: date,
          scheduledTime,
          takenTime: null,
          status: 'Pending',
          period: inferPeriodFromTime(scheduledTime),
          inputMethod: 'MANUAL',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        createdLogs.push(created);
      }
    }

    return [...existingLogs, ...createdLogs];
  }

  async getMedicineHistory(elderlyId: string, date?: string): Promise<MedicineLog[]> {
    if (!elderlyId) {
      throw new ValidationError('elderlyId is required');
    }
    const logs = await this.medicineLogsRepository.findByElderlyId(elderlyId);
    if (date) {
      return logs.filter(log => log.scheduledDate === date);
    }
    return logs;
  }

  async generateReport(elderlyId: string, timeframe: 'daily' | 'weekly' | 'monthly' | 'all'): Promise<MedicineReportSummary> {
    const todayDate = new Date();
    let startDate = new Date(0); // Epoch for all time
    let endDate = new Date();

    if (timeframe === 'daily') {
      startDate = new Date(todayDate.setHours(0, 0, 0, 0));
    } else if (timeframe === 'weekly') {
      startDate = new Date(todayDate);
      startDate.setDate(todayDate.getDate() - 7);
      startDate.setHours(0, 0, 0, 0);
    } else if (timeframe === 'monthly') {
      startDate = new Date(todayDate.getFullYear(), todayDate.getMonth(), 1);
    }

    let logs: MedicineLog[] = [];
    if (timeframe === 'all') {
      logs = await this.medicineLogsRepository.findByElderlyId(elderlyId);
    } else {
      logs = await this.medicineLogsRepository.findLogsByDateRange(elderlyId, startDate.toISOString(), endDate.toISOString());
    }

    let taken = 0;
    let missed = 0;
    let pending = 0;
    const uniqueMedicines = new Set<string>();

    const todayString = new Date().toISOString().split('T')[0];
    const todayLogs = [];

    for (const log of logs) {
      uniqueMedicines.add(log.medicineName);
      if (log.status === 'Taken') taken++;
      if (log.status === 'Missed' || log.status === 'Not Taken') missed++;
      if (log.status === 'Pending') pending++;

      if (log.scheduledDate === todayString) {
        todayLogs.push({
          medicineName: log.medicineName,
          status: log.status,
          scheduledTime: log.scheduledTime,
          takenTime: log.takenTime,
        });
      }
    }

    const totalDoses = taken + missed + pending;
    let adherence = '0%';
    if (totalDoses > 0) {
      const pastDoses = taken + missed;
      if (pastDoses > 0) {
        adherence = `${Math.round((taken / pastDoses) * 100)}%`;
      }
    }

    return {
      elderlyName: 'Elderly Person',
      totalMedicines: uniqueMedicines.size,
      taken,
      missed,
      pending,
      adherence,
      today: todayLogs,
    };
  }
}
