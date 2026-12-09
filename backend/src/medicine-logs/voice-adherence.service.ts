import type { MedicineLogsService } from './medicine-logs.service';
import type {
  MedicineLog,
  MedicineLogStatus,
  VoiceAdherenceRequest,
  VoiceAdherenceResult,
  VoiceCandidateMedicine,
} from './medicine-logs.types';
import {
  classifyVoiceIntent,
  detectPeriodCue,
  extractDistinctiveMedicineTokens,
  normalizeSpeechText,
} from './voice-adherence.nlp';

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toCandidate(log: MedicineLog): VoiceCandidateMedicine {
  return {
    logId: log.id,
    medicineId: log.medicineId,
    medicineName: log.medicineName,
    dosage: log.dosage,
    scheduledTime: log.scheduledTime,
    ...(log.period ? { period: log.period } : {}),
    status: log.status,
  };
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }
  return dp[m]![n]!;
}

/**
 * Matches spoken text against today's scheduled medicine logs.
 * Returns matched logs (grouped by distinct medicine names if needed).
 */
function findMatchingLogs(text: string, logs: MedicineLog[]): MedicineLog[] {
  const normalized = normalizeSpeechText(text).toLowerCase();
  const spokenTokens = normalized.split(/\s+/).filter((t) => t.length >= 4);

  const exactMatches: MedicineLog[] = [];
  for (const log of logs) {
    const fullNameLower = log.medicineName.toLowerCase();
    if (normalized.includes(fullNameLower)) {
      exactMatches.push(log);
      continue;
    }

    const tokens = extractDistinctiveMedicineTokens(log.medicineName);
    const hasExactToken = tokens.some((token) => {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(normalized) || normalized.includes(token);
    });

    if (hasExactToken) {
      exactMatches.push(log);
      continue;
    }

    // Mild fuzzy match for STT spelling variations (e.g. "metformine" -> "metformin")
    const hasFuzzyToken = tokens.some(
      (token) =>
        token.length >= 6 &&
        spokenTokens.some((spoken) => Math.abs(spoken.length - token.length) <= 2 && levenshtein(spoken, token) <= 2),
    );
    if (hasFuzzyToken) {
      exactMatches.push(log);
    }
  }

  return exactMatches;
}

function mapIntentToStatus(intent: 'MEDICINE_TAKEN' | 'MEDICINE_NOT_TAKEN' | 'MEDICINE_PENDING'): MedicineLogStatus {
  if (intent === 'MEDICINE_TAKEN') return 'Taken';
  if (intent === 'MEDICINE_NOT_TAKEN') return 'Not Taken';
  return 'Pending';
}

export class VoiceAdherenceService {
  constructor(private readonly medicineLogsService: MedicineLogsService) {}

  async processVoiceStatement(
    patientId: string,
    request: VoiceAdherenceRequest,
  ): Promise<VoiceAdherenceResult> {
    const scheduledDate = request.scheduledDate ?? getTodayDateString();
    const rawText = request.recognizedText.trim();

    // Load today's scheduled logs (syncing from active Medicine schedules if missing, without duplicates)
    const todayLogs = await this.medicineLogsService.syncScheduleLogsForDate(
      patientId,
      scheduledDate,
    );

    const scheduledNames = Array.from(new Set(todayLogs.map((l) => l.medicineName)));

    // 1. Direct clarification selection via UI chip click (selectedLogId + pendingIntent)
    if (request.selectedLogId && request.pendingIntent) {
      const selectedLog = todayLogs.find((l) => l.id === request.selectedLogId);
      if (!selectedLog) {
        return {
          outcome: 'MEDICINE_NOT_FOUND',
          intent: request.pendingIntent,
          confidence: 1,
          updated: false,
          duplicatePrevented: false,
          recognizedText: rawText || 'Manual selection',
          message: 'The selected medicine dose could not be found in today’s schedule.',
        };
      }

      return this.applyStatusToLog(
        selectedLog,
        request.pendingIntent,
        1,
        rawText || selectedLog.medicineName,
        request.language,
      );
    }

    // 2. If user is answering a previous "which medicine?" prompt by voice
    const isClarificationTurn =
      Boolean(request.pendingIntent) && Boolean(request.candidateLogIds?.length);
    const candidateLogs = isClarificationTurn
      ? todayLogs.filter((l) => request.candidateLogIds!.includes(l.id))
      : todayLogs;

    // Classify intent using multilingual NLP + safety rules
    const nlpResult = await classifyVoiceIntent(rawText, {
      scheduledMedicineNames: scheduledNames,
      ...(request.speechConfidence !== undefined
        ? { speechConfidence: request.speechConfidence }
        : {}),
      allowClarificationBareMedicine: isClarificationTurn,
    });

    // If this is a clarification turn, check if the user spoke a medicine name/period
    // without repeating the full verb (e.g., "Metformin" or "the morning one")
    let effectiveIntent = nlpResult.intent;
    let effectiveConfidence = nlpResult.confidence;
    if (isClarificationTurn && effectiveIntent === 'UNCLEAR') {
      const matchedInClarification = findMatchingLogs(rawText, candidateLogs);
      const periodInClarification = detectPeriodCue(rawText);
      const hasUnclearOrNoise = nlpResult.safetyReason?.includes('filler') || nlpResult.safetyReason?.includes('Empty');
      if (!hasUnclearOrNoise && (matchedInClarification.length > 0 || periodInClarification)) {
        effectiveIntent = request.pendingIntent!;
        effectiveConfidence = 0.9;
      }
    }

    // 3. Handle UNCLEAR speech -> NEVER update DB
    if (effectiveIntent === 'UNCLEAR') {
      return {
        outcome: 'UNCLEAR_SPEECH',
        intent: 'UNCLEAR',
        confidence: effectiveConfidence,
        updated: false,
        duplicatePrevented: false,
        recognizedText: rawText,
        ...(nlpResult.safetyReason ? { safetyReason: nlpResult.safetyReason } : {}),
        message:
          'I could not understand clearly whether you took your medicine. No changes were made. Please speak clearly again.',
      };
    }

    // 4. Handle MEDICINE_UNCERTAIN -> NEVER update DB, ask clarification
    if (effectiveIntent === 'MEDICINE_UNCERTAIN') {
      return {
        outcome: 'NEEDS_CLARIFICATION',
        intent: 'MEDICINE_UNCERTAIN',
        confidence: effectiveConfidence,
        updated: false,
        duplicatePrevented: false,
        recognizedText: rawText,
        ...(nlpResult.safetyReason ? { safetyReason: nlpResult.safetyReason } : {}),
        message:
          'It sounds like you are unsure whether you took your medicine. No changes were made — please check your pill organizer and confirm when ready.',
        candidates: todayLogs.map(toCandidate),
      };
    }

    // 5. Check scheduled medicines for today
    if (todayLogs.length === 0) {
      return {
        outcome: 'NO_MEDICINES_SCHEDULED',
        intent: effectiveIntent,
        confidence: effectiveConfidence,
        updated: false,
        duplicatePrevented: false,
        recognizedText: rawText,
        message: `You have no medicines scheduled for ${scheduledDate}.`,
      };
    }

    // 6. Match target medicine(s) in today's schedule
    const searchPool = candidateLogs.length > 0 ? candidateLogs : todayLogs;
    const explicitMatches = findMatchingLogs(rawText, searchPool);
    const periodCue = nlpResult.periodCue ?? detectPeriodCue(rawText);

    // Check if user explicitly mentioned multiple distinct medicines -> ask which medicine
    if (explicitMatches.length > 1) {
      const distinctMedicineIds = new Set(explicitMatches.map((m) => m.medicineId));

      // If multiple doses of the SAME medicine exist today, narrow by period or pending status
      if (distinctMedicineIds.size === 1) {
        let narrowed = periodCue
          ? explicitMatches.filter((m) => m.period === periodCue)
          : explicitMatches;

        if (narrowed.length > 1 && effectiveIntent === 'MEDICINE_TAKEN') {
          const pendingOnly = narrowed.filter((m) => m.status !== 'Taken');
          if (pendingOnly.length === 1) {
            narrowed = pendingOnly;
          }
        }

        if (narrowed.length === 1) {
          return this.applyStatusToLog(
            narrowed[0]!,
            effectiveIntent,
            effectiveConfidence,
            rawText,
            request.language,
            nlpResult.safetyReason,
          );
        }

        return {
          outcome: 'NEEDS_CLARIFICATION',
          intent: effectiveIntent,
          confidence: effectiveConfidence,
          updated: false,
          duplicatePrevented: false,
          recognizedText: rawText,
          message: `You have multiple doses of ${explicitMatches[0]!.medicineName} scheduled today. Please choose which dose you mean.`,
          candidates: (narrowed.length > 0 ? narrowed : explicitMatches).map(toCandidate),
        };
      }

      // Multiple distinct medicines mentioned -> ALWAYS ask which one (never mark all)
      return {
        outcome: 'NEEDS_CLARIFICATION',
        intent: effectiveIntent,
        confidence: effectiveConfidence,
        updated: false,
        duplicatePrevented: false,
        recognizedText: rawText,
        message:
          'You mentioned multiple medicines. Please select or say which single medicine you want to update.',
        candidates: explicitMatches.map(toCandidate),
      };
    }

    // Exactly 1 medicine explicitly matched
    if (explicitMatches.length === 1) {
      return this.applyStatusToLog(
        explicitMatches[0]!,
        effectiveIntent,
        effectiveConfidence,
        rawText,
        request.language,
        nlpResult.safetyReason,
      );
    }

    // No medicine name explicitly mentioned in speech:
    // Check if only 1 medicine is scheduled in the search pool
    if (searchPool.length === 1) {
      return this.applyStatusToLog(
        searchPool[0]!,
        effectiveIntent,
        effectiveConfidence,
        rawText,
        request.language,
        nlpResult.safetyReason,
      );
    }

    // Multiple medicines scheduled today without a specific medicine name:
    // Check if a period cue uniquely identifies 1 dose
    if (periodCue) {
      const periodMatches = searchPool.filter((l) => l.period === periodCue);
      if (periodMatches.length === 1) {
        return this.applyStatusToLog(
          periodMatches[0]!,
          effectiveIntent,
          effectiveConfidence,
          rawText,
          request.language,
          nlpResult.safetyReason,
        );
      }
      if (periodMatches.length > 1) {
        const targetStatus = mapIntentToStatus(effectiveIntent);
        if (periodMatches.every((l) => l.status === targetStatus)) {
          return {
            outcome: 'ALREADY_CONFIRMED',
            intent: effectiveIntent,
            confidence: effectiveConfidence,
            updated: false,
            duplicatePrevented: true,
            recognizedText: rawText,
            message: `All your ${periodCue.toLowerCase()} medicines are already marked as ${targetStatus.toUpperCase()}.`,
          };
        }
        return {
          outcome: 'NEEDS_CLARIFICATION',
          intent: effectiveIntent,
          confidence: effectiveConfidence,
          updated: false,
          duplicatePrevented: false,
          recognizedText: rawText,
          message: `You have ${periodMatches.length} medicines scheduled for ${periodCue}. Which medicine did you mean?`,
          candidates: periodMatches.map(toCandidate),
        };
      }
    }

    // If all scheduled medicines already have the target status, prevent duplicate action
    const targetStatus = mapIntentToStatus(effectiveIntent);
    if (searchPool.every((l) => l.status === targetStatus)) {
      return {
        outcome: 'ALREADY_CONFIRMED',
        intent: effectiveIntent,
        confidence: effectiveConfidence,
        updated: false,
        duplicatePrevented: true,
        recognizedText: rawText,
        message: `All scheduled medicines for today are already marked as ${targetStatus.toUpperCase()}.`,
      };
    }

    // Safety Rule: Never automatically mark all medicines; ask which medicine
    return {
      outcome: 'NEEDS_CLARIFICATION',
      intent: effectiveIntent,
      confidence: effectiveConfidence,
      updated: false,
      duplicatePrevented: false,
      recognizedText: rawText,
      message:
        effectiveIntent === 'MEDICINE_TAKEN'
          ? 'You have multiple medicines scheduled today. Which medicine did you take?'
          : 'You have multiple medicines scheduled today. Which medicine are you referring to?',
      candidates: searchPool.map(toCandidate),
    };
  }

  private async applyStatusToLog(
    targetLog: MedicineLog,
    intent: 'MEDICINE_TAKEN' | 'MEDICINE_NOT_TAKEN' | 'MEDICINE_PENDING',
    confidence: number,
    recognizedText: string,
    language?: string,
    safetyReason?: string,
  ): Promise<VoiceAdherenceResult> {
    const newStatus = mapIntentToStatus(intent);

    // Duplicate prevention: if already in this state, do not re-confirm or create duplicate entries.
    // Exception: first-time voice confirmation of an existing default 'Pending' dose still records
    // voice metadata (inputMethod='VOICE', recognizedText, detectedIntent) on the existing log.
    const isFirstVoicePendingRecord =
      newStatus === 'Pending' &&
      targetLog.status === 'Pending' &&
      !(targetLog.inputMethod === 'VOICE' && targetLog.detectedIntent === 'MEDICINE_PENDING');

    if (targetLog.status === newStatus && !isFirstVoicePendingRecord) {
      const timeInfo =
        newStatus === 'Taken' && targetLog.takenTime ? ` at ${targetLog.takenTime}` : '';
      return {
        outcome: 'ALREADY_CONFIRMED',
        intent,
        confidence,
        updated: false,
        duplicatePrevented: true,
        recognizedText,
        ...(safetyReason ? { safetyReason } : {}),
        log: targetLog,
        message: `${targetLog.medicineName} has already been marked as ${newStatus.toUpperCase()}${timeInfo}.`,
      };
    }

    const now = new Date();
    const confirmationTimestamp = newStatus === 'Taken' ? now.toISOString() : null;
    const takenTime =
      newStatus === 'Taken'
        ? now.toLocaleTimeString('en-US', {
            hour12: true,
            hour: '2-digit',
            minute: '2-digit',
          })
        : undefined;

    const updatedLog = await this.medicineLogsService.updateLogStatus(
      targetLog.id,
      newStatus,
      undefined,
      takenTime,
      {
        confirmationTimestamp,
        inputMethod: 'VOICE',
        recognizedText,
        detectedIntent: intent,
        ...(language ? { voiceLanguage: language } : {}),
      },
    );

    let message: string;
    if (newStatus === 'Taken') {
      message = `Your medicine (${updatedLog.medicineName}) has been marked as TAKEN successfully.`;
    } else if (newStatus === 'Not Taken') {
      message = `Your medicine (${updatedLog.medicineName}) has been marked as NOT TAKEN.`;
    } else {
      message = `Your medicine (${updatedLog.medicineName}) status has been kept as PENDING.`;
    }

    return {
      outcome: 'UPDATED',
      intent,
      confidence,
      updated: true,
      duplicatePrevented: false,
      recognizedText,
      ...(safetyReason ? { safetyReason } : {}),
      log: updatedLog,
      message,
    };
  }
}
