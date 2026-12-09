import { Router } from 'express';
import type { MedicineLogsController } from './medicine-logs.controller';
import { requireAuth } from '../middleware/auth.middleware';
import { requirePatientAccess } from '../middleware/patient-access.middleware';
import type { IUserRepository } from '../db/user.repository';

export function createMedicineLogsRouter(
  controller: MedicineLogsController,
  userRepository: IUserRepository,
): Router {
  const router = Router();

  // Require authentication for all routes
  router.use(requireAuth);
  const patientAccess = requirePatientAccess(userRepository);

  // POST /api/medicine-logs
  router.post('/', controller.createLog);

  /**
   * @openapi
   * /api/medicine-logs/voice:
   *   post:
   *     summary: Process spoken medicine adherence confirmation (English, Hindi, Gujarati)
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/VoiceAdherenceRequest'
   *     responses:
   *       200:
   *         description: Voice intent classification and adherence update result
   */
  router.post('/voice', patientAccess, controller.processVoiceAdherence);

  // PATCH /api/medicine-logs/:id/status
  router.patch('/:id/status', controller.updateLogStatus);

  // GET /api/medicine-logs/:elderlyId
  router.get('/:elderlyId', patientAccess, controller.getLogsByElderly);

  return router;
}

export function createMedicineReportRouter(
  controller: MedicineLogsController,
  userRepository: IUserRepository,
): Router {
  const router = Router();

  // Require authentication for all routes
  router.use(requireAuth);
  const patientAccess = requirePatientAccess(userRepository);

  // GET /api/medicine-report/:elderlyId
  router.get('/:elderlyId', patientAccess, controller.getReport);

  // GET /api/medicine-report/:elderlyId/daily
  router.get('/:elderlyId/daily', patientAccess, controller.getDailyReport);

  // GET /api/medicine-report/:elderlyId/weekly
  router.get('/:elderlyId/weekly', patientAccess, controller.getWeeklyReport);

  // GET /api/medicine-report/:elderlyId/monthly
  router.get('/:elderlyId/monthly', patientAccess, controller.getMonthlyReport);

  return router;
}
