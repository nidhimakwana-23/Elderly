import type { Request, Response } from 'express';
import { logger } from '../utils/logger';
import { MedicineLogsService, ValidationError } from './medicine-logs.service';
import type { VoiceAdherenceService } from './voice-adherence.service';
import { MEDICINE_LOG_STATUSES, VoiceAdherenceRequestSchema, type MedicineLogStatus } from './medicine-logs.types';

export class MedicineLogsController {
  constructor(
    private readonly medicineLogsService: MedicineLogsService,
    private readonly voiceAdherenceService?: VoiceAdherenceService,
  ) { }

  createLog = async (req: Request, res: Response): Promise<void> => {
    try {
      const log = await this.medicineLogsService.logMedicine(req.body);
      res.status(201).json({ message: 'Medicine log created successfully', log });
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({ error: error.message });
      } else {
        logger.error('[MedicineLogsController.createLog] Create Medicine Log Error:', error);
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  };

  getLogsByElderly = async (req: Request, res: Response): Promise<void> => {
    try {
      const elderlyId = req.params.elderlyId as string;
      if (!elderlyId) {
        res.status(400).json({ error: 'Elderly ID is required' });
        return;
      }
      const date = req.query.date as string | undefined;
      const sync = req.query.sync === 'true';
      const logs =
        sync && date
          ? await this.medicineLogsService.syncScheduleLogsForDate(elderlyId, date)
          : await this.medicineLogsService.getMedicineHistory(elderlyId, date);
      res.json({ logs });
    } catch (error) {
      logger.error('[MedicineLogsController.getLogsByElderly] Get Medicine History Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };

  updateLogStatus = async (req: Request, res: Response): Promise<void> => {
    try {
      const logId = req.params.id as string;
      const { status, skippedReason, takenTime, confirmationTimestamp, inputMethod, recognizedText } = req.body;
      if (!logId || !status) {
        res.status(400).json({ error: 'Log ID and status are required' });
        return;
      }
      if (!MEDICINE_LOG_STATUSES.includes(status as MedicineLogStatus)) {
        res.status(400).json({ error: `Invalid status. Allowed: ${MEDICINE_LOG_STATUSES.join(', ')}` });
        return;
      }
      const updatedLog = await this.medicineLogsService.updateLogStatus(
        logId,
        status as MedicineLogStatus,
        skippedReason,
        takenTime,
        {
          ...(confirmationTimestamp !== undefined ? { confirmationTimestamp } : {}),
          ...(inputMethod !== undefined ? { inputMethod } : {}),
          ...(recognizedText !== undefined ? { recognizedText } : {}),
        },
      );
      res.json({ message: 'Log status updated successfully', log: updatedLog });
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({ error: error.message });
      } else {
        logger.error('[MedicineLogsController.updateLogStatus] Update Log Status Error:', error);
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  };

  processVoiceAdherence = async (req: Request, res: Response): Promise<void> => {
    try {
      const callerId = req.user?.id;
      if (!callerId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      if (!this.voiceAdherenceService) {
        res.status(503).json({ error: 'Voice adherence service is not configured.' });
        return;
      }

      const parsed = VoiceAdherenceRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues.map((i) => i.message).join(', ') || 'Invalid request body.',
        });
        return;
      }

      const targetPatientId = parsed.data.patientId?.trim() || callerId;
      const result = await this.voiceAdherenceService.processVoiceStatement(
        targetPatientId,
        parsed.data,
      );
      res.status(200).json(result);
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({ error: error.message });
      } else {
        logger.error('[MedicineLogsController.processVoiceAdherence] Voice Adherence Error:', error);
        res.status(500).json({ error: 'Internal server error' });
      }
    }
  };

  getReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const elderlyId = req.params.elderlyId as string;
      if (!elderlyId) {
        res.status(400).json({ error: 'Elderly ID is required' });
        return;
      }
      const report = await this.medicineLogsService.generateReport(elderlyId, 'all');
      res.json(report);
    } catch (error) {
      logger.error('[MedicineLogsController.getReport] Get Medicine Report Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };

  getDailyReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const elderlyId = req.params.elderlyId as string;
      if (!elderlyId) {
        res.status(400).json({ error: 'Elderly ID is required' });
        return;
      }
      const report = await this.medicineLogsService.generateReport(elderlyId, 'daily');
      res.json(report);
    } catch (error) {
      logger.error('[MedicineLogsController.getDailyReport] Get Daily Report Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };

  getWeeklyReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const elderlyId = req.params.elderlyId as string;
      if (!elderlyId) {
        res.status(400).json({ error: 'Elderly ID is required' });
        return;
      }
      const report = await this.medicineLogsService.generateReport(elderlyId, 'weekly');
      res.json(report);
    } catch (error) {
      logger.error('[MedicineLogsController.getWeeklyReport] Get Weekly Report Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };

  getMonthlyReport = async (req: Request, res: Response): Promise<void> => {
    try {
      const elderlyId = req.params.elderlyId as string;
      if (!elderlyId) {
        res.status(400).json({ error: 'Elderly ID is required' });
        return;
      }
      const report = await this.medicineLogsService.generateReport(elderlyId, 'monthly');
      res.json(report);
    } catch (error) {
      logger.error('[MedicineLogsController.getMonthlyReport] Get Monthly Report Error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}
