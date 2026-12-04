import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { validate, schemas } from '../validate.js';
import {
  listFlaggedForIntervention,
  listInterventions,
  createIntervention,
  buildSummaryDraft,
  listStudentAttendanceIssues,
  adjustStudentAttendance,
  CAUSE_CATEGORIES,
} from '../services/interventions.js';

const router = Router();
router.use(requireAuth);

router.get('/flagged', async (req, res) => {
  const { search = '', course = '', programId } = req.query;
  res.json(await listFlaggedForIntervention({ search, course, user: req.user, programId: programId ? Number(programId) : null }));
});

router.get('/causes', (req, res) => {
  res.json({ causeCategories: CAUSE_CATEGORIES });
});

router.get('/student/:studentId', async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ error: 'Invalid student id' });
  const data = await listInterventions(studentId, { user: req.user });
  if (!data) return res.status(404).json({ error: 'Student not found' });
  res.json(data);
});

router.post('/student/:studentId/summary', async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ error: 'Invalid student id' });
  const draft = await buildSummaryDraft(studentId, req.body || {}, req.user);
  if (!draft) return res.status(404).json({ error: 'Student not found' });
  res.json(draft);
});

router.get('/student/:studentId/attendance-issues', async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ error: 'Invalid student id' });
  const data = await listStudentAttendanceIssues(studentId, { user: req.user });
  if (!data) return res.status(404).json({ error: 'Student not found' });
  res.json(data);
});

router.post('/student/:studentId/adjust-attendance', validate(schemas.interventionAdjustAttendance), async (req, res) => {
  const studentId = Number(req.params.studentId);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ error: 'Invalid student id' });
  const result = await adjustStudentAttendance({ ...req.body, studentId, user: req.user });
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json(result);
});

router.post('/', async (req, res) => {
  const studentId = Number(req.body?.studentId);
  if (!Number.isInteger(studentId) || studentId <= 0) return res.status(400).json({ error: 'studentId is required' });
  const result = await createIntervention({ ...req.body, studentId }, req.user);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.status(201).json(result);
});

export default router;