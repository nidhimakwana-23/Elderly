/**
 * Automated test suite for Voice-Based Medicine Adherence Tracking.
 * Run with: npx tsx scripts/test-voice-adherence.ts
 */

import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { IMedicineLogsRepository } from '../src/db/medicine-logs.repository';
import type { IMedicineRepository } from '../src/db/medicine.repository';
import type { IUserRepository } from '../src/db/user.repository';
import type { Medicine } from '../src/medicine/medicine.types';
import type { MedicineLog } from '../src/medicine-logs/medicine-logs.types';
import { MedicineLogsService } from '../src/medicine-logs/medicine-logs.service';
import { VoiceAdherenceService } from '../src/medicine-logs/voice-adherence.service';
import { MedicineLogsController } from '../src/medicine-logs/medicine-logs.controller';
import { createMedicineLogsRouter } from '../src/medicine-logs/medicine-logs.router';
import { classifyVoiceIntent, validateNlpSafety } from '../src/medicine-logs/voice-adherence.nlp';

process.env['JWT_SECRET'] = process.env['JWT_SECRET'] || 'test-voice-jwt-secret-12345';
const JWT_SECRET = process.env['JWT_SECRET'];

const TODAY = (() => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
})();

class InMemoryMedicineLogsRepository implements IMedicineLogsRepository {
  public logs: MedicineLog[] = [];

  async create(log: MedicineLog): Promise<MedicineLog> {
    this.logs.push({ ...log });
    return { ...log };
  }

  async findByElderlyId(elderlyId: string): Promise<MedicineLog[]> {
    return this.logs.filter((l) => l.elderlyId === elderlyId).map((l) => ({ ...l }));
  }

  async findById(id: string): Promise<MedicineLog | null> {
    const found = this.logs.find((l) => l.id === id);
    return found ? { ...found } : null;
  }

  async update(id: string, partialLog: Partial<MedicineLog>): Promise<MedicineLog | null> {
    const idx = this.logs.findIndex((l) => l.id === id);
    if (idx === -1) return null;
    this.logs[idx] = {
      ...this.logs[idx]!,
      ...partialLog,
      updatedAt: new Date().toISOString(),
    };
    return { ...this.logs[idx]! };
  }

  async findLogsByDateRange(elderlyId: string, startDate: string, endDate: string): Promise<MedicineLog[]> {
    return this.logs
      .filter((l) => l.elderlyId === elderlyId && l.scheduledDate >= startDate && l.scheduledDate <= endDate)
      .map((l) => ({ ...l }));
  }
}

class InMemoryMedicineRepository implements IMedicineRepository {
  public medicines: Medicine[] = [];

  async create(medicine: Medicine): Promise<Medicine> {
    this.medicines.push({ ...medicine });
    return { ...medicine };
  }

  async findById(id: string): Promise<Medicine | undefined> {
    return this.medicines.find((m) => m.id === id);
  }

  async findAll(patient_id: string): Promise<Medicine[]> {
    return this.medicines.filter((m) => m.patient_id === patient_id);
  }

  async update(id: string, updates: Partial<Medicine>): Promise<Medicine | undefined> {
    const idx = this.medicines.findIndex((m) => m.id === id);
    if (idx === -1) return undefined;
    this.medicines[idx] = { ...this.medicines[idx]!, ...updates };
    return this.medicines[idx];
  }

  async softDelete(id: string): Promise<boolean> {
    const idx = this.medicines.findIndex((m) => m.id === id);
    if (idx === -1) return false;
    this.medicines.splice(idx, 1);
    return true;
  }

  async delete(id: string): Promise<boolean> {
    return this.softDelete(id);
  }
}

const PATIENT_SINGLE = 'patient-single-001';
const PATIENT_MULTI = 'patient-multi-002';
const PATIENT_SCHEDULE_ONLY = 'patient-schedule-003';
const CAREGIVER_ID = 'caregiver-001';
const STRANGER_ID = 'stranger-999';

const mockUserRepository: IUserRepository = {
  findByEmail: async () => undefined,
  create: async (u) => u,
  createFamilyProfile: async (p) => p,
  getFamilyProfilesByUserId: async (callerId: string) => {
    if (callerId === CAREGIVER_ID) {
      return [
        {
          id: 'fam-1',
          userId: PATIENT_SINGLE,
          linkedToUserId: CAREGIVER_ID,
          medicalCondition: 'Diabetes',
          emergencyContacts: ['999'],
        },
      ];
    }
    return [];
  },
};

function makeLog(overrides: Partial<MedicineLog> & { id: string; medicineId: string; elderlyId: string; medicineName: string }): MedicineLog {
  const now = new Date().toISOString();
  return {
    dosage: '1 tablet',
    scheduledDate: TODAY,
    scheduledTime: '08:00 AM',
    takenTime: null,
    status: 'Pending',
    period: 'Morning',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function runTests(): Promise<void> {
  console.log('--- Running Voice-Based Medicine Adherence Tests ---');

  const logsRepo = new InMemoryMedicineLogsRepository();
  const medRepo = new InMemoryMedicineRepository();
  const logsService = new MedicineLogsService(logsRepo, medRepo);
  const voiceService = new VoiceAdherenceService(logsService);

  // Seed single-medicine patient
  logsRepo.logs.push(
    makeLog({
      id: 'log-single-1',
      medicineId: 'med-single-1',
      elderlyId: PATIENT_SINGLE,
      medicineName: 'Metformin HCl 500mg',
    }),
  );

  // Seed multi-medicine patient
  logsRepo.logs.push(
    makeLog({
      id: 'log-multi-1',
      medicineId: 'med-multi-1',
      elderlyId: PATIENT_MULTI,
      medicineName: 'Metformin HCl 500mg',
      scheduledTime: '08:00 AM',
      period: 'Morning',
    }),
    makeLog({
      id: 'log-multi-2',
      medicineId: 'med-multi-2',
      elderlyId: PATIENT_MULTI,
      medicineName: 'Vitamin D3 2000IU',
      scheduledTime: '09:00 PM',
      period: 'Night',
    }),
  );

  // Seed schedule-only patient (no MedicineLog yet for today)
  medRepo.medicines.push({
    id: 'med-sched-1',
    patient_id: PATIENT_SCHEDULE_ONLY,
    medicine_name: 'Amlodipine 5mg',
    medicine_type: 'Tablet',
    dosage: '1 tablet',
    frequency: 'Once Daily',
    timing: ['After Breakfast'],
    start_date: '2026-01-01',
    reminder_enabled: true,
    reminder_times: ['08:30'],
    status: 'Active',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  // ── Test 1: Patient says medicine taken (English, Gujarati, Hindi) ──────────
  console.log('Test 1: Medicine taken (EN / GU / HI)');
  const resTakenEn = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'I have taken my medicine today.',
    language: 'en-IN',
    scheduledDate: TODAY,
  });
  assert.equal(resTakenEn.intent, 'MEDICINE_TAKEN');
  assert.equal(resTakenEn.updated, true);
  assert.equal(resTakenEn.log?.status, 'Taken');
  assert.equal(resTakenEn.log?.inputMethod, 'VOICE');
  assert.equal(resTakenEn.log?.recognizedText, 'I have taken my medicine today.');
  assert.ok(resTakenEn.log?.takenTime, 'takenTime should be saved');
  assert.ok(resTakenEn.log?.confirmationTimestamp, 'confirmationTimestamp should be saved');

  const nlpGuTaken = await classifyVoiceIntent('મેં આજે દવા લઈ લીધી છે.');
  assert.equal(nlpGuTaken.intent, 'MEDICINE_TAKEN');
  const nlpHiTaken = await classifyVoiceIntent('आज मैंने दवाई ले ली है।');
  assert.equal(nlpHiTaken.intent, 'MEDICINE_TAKEN');
  console.log('✓ Test 1 Passed');

  // ── Test 2: Patient says medicine not taken ───────────────────────────────
  console.log('Test 2: Medicine not taken (EN / GU / HI)');
  // Reset log-single-1 to Pending for test isolation
  await logsRepo.update('log-single-1', { status: 'Pending', takenTime: null, confirmationTimestamp: null });

  const resNotTakenEn = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'I forgot to take my tablet.',
    language: 'en-IN',
    scheduledDate: TODAY,
  });
  assert.equal(resNotTakenEn.intent, 'MEDICINE_NOT_TAKEN');
  assert.equal(resNotTakenEn.updated, true);
  assert.equal(resNotTakenEn.log?.status, 'Not Taken');
  assert.equal(resNotTakenEn.log?.takenTime, null);

  const nlpGuNotTaken = await classifyVoiceIntent('મેં આજે દવા નથી લીધી.');
  assert.equal(nlpGuNotTaken.intent, 'MEDICINE_NOT_TAKEN');
  const nlpHiNotTaken = await classifyVoiceIntent('आज मैंने दवाई नहीं ली।');
  assert.equal(nlpHiNotTaken.intent, 'MEDICINE_NOT_TAKEN');
  console.log('✓ Test 2 Passed');

  // ── Test 3: Patient says medicine will be taken later -> PENDING ──────────
  console.log('Test 3: Medicine will be taken later -> Pending');
  const resPending = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'I will take my medicine later.',
    language: 'en-IN',
    scheduledDate: TODAY,
  });
  assert.equal(resPending.intent, 'MEDICINE_PENDING');
  assert.equal(resPending.log?.status, 'Pending');
  assert.equal(resPending.log?.takenTime, null);
  assert.equal(resPending.log?.inputMethod, 'VOICE');

  const nlpGuPending = await classifyVoiceIntent('હું દવા પછી લઈશ.');
  assert.equal(nlpGuPending.intent, 'MEDICINE_PENDING');
  const nlpHiPending = await classifyVoiceIntent('मैं दवाई बाद में लूंगा।');
  assert.equal(nlpHiPending.intent, 'MEDICINE_PENDING');
  console.log('✓ Test 3 Passed');

  // ── Test 4: Patient says they don't remember -> ask clarification ─────────
  console.log("Test 4: Patient doesn't remember -> ask clarification, no DB update");
  const beforeUncertain = await logsRepo.findById('log-single-1');
  const resUncertain = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: "I don't remember whether I took my medicine.",
    language: 'en-IN',
    scheduledDate: TODAY,
  });
  assert.equal(resUncertain.intent, 'MEDICINE_UNCERTAIN');
  assert.equal(resUncertain.outcome, 'NEEDS_CLARIFICATION');
  assert.equal(resUncertain.updated, false);
  const afterUncertain = await logsRepo.findById('log-single-1');
  assert.equal(afterUncertain?.status, beforeUncertain?.status);

  const nlpGuUncertain = await classifyVoiceIntent('મને યાદ નથી કે દવા લીધી કે નહીં.');
  assert.equal(nlpGuUncertain.intent, 'MEDICINE_UNCERTAIN');
  const nlpHiUncertain = await classifyVoiceIntent('मुझे याद नहीं कि दवाई ली या नहीं');
  assert.equal(nlpHiUncertain.intent, 'MEDICINE_UNCERTAIN');
  console.log('✓ Test 4 Passed');

  // ── Test 5: Unclear speech or bare medicine mention -> NO DB update ───────
  console.log('Test 5: Unclear words / bare medicine mention -> no DB update');
  const resNoise = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'um testing',
    language: 'en-IN',
    scheduledDate: TODAY,
  });
  assert.equal(resNoise.intent, 'UNCLEAR');
  assert.equal(resNoise.outcome, 'UNCLEAR_SPEECH');
  assert.equal(resNoise.updated, false);

  const resLowConf = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'I took my medicine',
    speechConfidence: 0.25,
    scheduledDate: TODAY,
  });
  assert.equal(resLowConf.intent, 'UNCLEAR');
  assert.equal(resLowConf.updated, false);

  // Mentioning medicine name alone MUST NEVER mark as TAKEN
  const resBareMed = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'Metformin',
    scheduledDate: TODAY,
  });
  assert.equal(resBareMed.intent, 'UNCLEAR');
  assert.equal(resBareMed.updated, false);
  console.log('✓ Test 5 Passed');

  // ── Test 6: Multiple medicines -> ask which medicine (never mark all) ─────
  console.log('Test 6: Multiple medicines -> ask which medicine');
  const resMultiGeneric = await voiceService.processVoiceStatement(PATIENT_MULTI, {
    recognizedText: 'I took my tablet.',
    scheduledDate: TODAY,
  });
  assert.equal(resMultiGeneric.outcome, 'NEEDS_CLARIFICATION');
  assert.equal(resMultiGeneric.updated, false);
  assert.equal(resMultiGeneric.candidates?.length, 2);

  // Explicit mention of 2 medicines in one utterance also asks which one
  const resMultiMentioned = await voiceService.processVoiceStatement(PATIENT_MULTI, {
    recognizedText: 'I took Metformin and Vitamin D3.',
    scheduledDate: TODAY,
  });
  assert.equal(resMultiMentioned.outcome, 'NEEDS_CLARIFICATION');
  assert.equal(resMultiMentioned.updated, false);
  assert.equal(resMultiMentioned.candidates?.length, 2);

  // Follow-up clarification updates ONLY the selected medicine
  const resDisambiguated = await voiceService.processVoiceStatement(PATIENT_MULTI, {
    recognizedText: 'Metformin',
    pendingIntent: 'MEDICINE_TAKEN',
    candidateLogIds: ['log-multi-1', 'log-multi-2'],
    scheduledDate: TODAY,
  });
  assert.equal(resDisambiguated.outcome, 'UPDATED');
  assert.equal(resDisambiguated.updated, true);
  assert.equal(resDisambiguated.log?.id, 'log-multi-1');
  assert.equal(resDisambiguated.log?.status, 'Taken');
  const otherMulti = await logsRepo.findById('log-multi-2');
  assert.equal(otherMulti?.status, 'Pending', 'Second medicine must remain Pending');
  console.log('✓ Test 6 Passed');

  // ── Test 7: Repeat same confirmation -> prevent duplicate entries ─────────
  console.log('Test 7: Repeat confirmation -> prevent duplicates');
  const countBefore = logsRepo.logs.length;
  const firstTakenTime = resDisambiguated.log?.takenTime;
  const resDuplicate = await voiceService.processVoiceStatement(PATIENT_MULTI, {
    recognizedText: 'I took Metformin.',
    scheduledDate: TODAY,
  });
  assert.equal(resDuplicate.outcome, 'ALREADY_CONFIRMED');
  assert.equal(resDuplicate.duplicatePrevented, true);
  assert.equal(resDuplicate.updated, false);
  assert.equal(logsRepo.logs.length, countBefore, 'No duplicate log row should be created');
  assert.equal(resDuplicate.log?.takenTime, firstTakenTime);
  console.log('✓ Test 7 Passed');

  // ── Test 8: "I have not taken medicine" NEVER marks as TAKEN ──────────────
  console.log('Test 8: Negative sentence safety check');
  await logsRepo.update('log-single-1', { status: 'Pending', takenTime: null });
  const resNegExact = await voiceService.processVoiceStatement(PATIENT_SINGLE, {
    recognizedText: 'I have not taken medicine',
    scheduledDate: TODAY,
  });
  assert.equal(resNegExact.intent, 'MEDICINE_NOT_TAKEN');
  assert.notEqual(resNegExact.log?.status, 'Taken');
  assert.equal(resNegExact.log?.status, 'Not Taken');

  // Safety validator override check (simulating faulty LLM output)
  const safetyOverridden = validateNlpSafety('I have NOT taken my medicine', {
    intent: 'MEDICINE_TAKEN',
    confidence: 0.99,
    languageDetected: 'en',
  });
  assert.equal(safetyOverridden.intent, 'MEDICINE_NOT_TAKEN');
  console.log('✓ Test 8 Passed');

  // ── Test 9: Schedule sync + Express HTTP auth & authorization ─────────────
  console.log('Test 9: HTTP endpoint, auth, patient isolation, and schedule sync');
  const app = express();
  app.use(express.json());
  const controller = new MedicineLogsController(logsService, voiceService);
  app.use('/api/medicine-logs', createMedicineLogsRouter(controller, mockUserRepository));

  const server = app.listen(0);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/api/medicine-logs`;

  try {
    const patientSchedToken = jwt.sign({ sub: PATIENT_SCHEDULE_ONLY, email: 'p3@example.com' }, JWT_SECRET);
    const strangerToken = jwt.sign({ sub: STRANGER_ID, email: 'stranger@example.com' }, JWT_SECRET);

    // 401 without token
    const unauthRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recognizedText: 'I took my medicine' }),
    });
    assert.equal(unauthRes.status, 401);

    // 403 when unlinked stranger tries to update PATIENT_SINGLE
    const forbiddenRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${strangerToken}`,
      },
      body: JSON.stringify({
        patientId: PATIENT_SINGLE,
        recognizedText: 'I took my medicine',
      }),
    });
    assert.equal(forbiddenRes.status, 403);

    // 200 when schedule-only patient speaks (auto-creates single log from active Medicine schedule without duplicates)
    const okRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${patientSchedToken}`,
      },
      body: JSON.stringify({
        patientId: PATIENT_SCHEDULE_ONLY,
        recognizedText: 'મેં આજે દવા લઈ લીધી છે.',
        language: 'gu-IN',
        scheduledDate: TODAY,
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      outcome: string;
      intent: string;
      updated: boolean;
      log?: MedicineLog;
    };
    assert.equal(okJson.outcome, 'UPDATED');
    assert.equal(okJson.intent, 'MEDICINE_TAKEN');
    assert.equal(okJson.updated, true);
    assert.equal(okJson.log?.medicineId, 'med-sched-1');
    assert.equal(okJson.log?.elderlyId, PATIENT_SCHEDULE_ONLY);
    assert.equal(okJson.log?.status, 'Taken');
    assert.equal(okJson.log?.inputMethod, 'VOICE');
    assert.equal(okJson.log?.recognizedText, 'મેં આજે દવા લઈ લીધી છે.');

    console.log('✓ Test 9 Passed');
  } finally {
    server.close();
  }

  console.log('\nALL 9 VOICE ADHERENCE TEST SUITES PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
