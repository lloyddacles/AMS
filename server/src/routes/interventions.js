import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { validate, schemas } from '../validate.js';
import {
  listFlaggedForIntervention,
  listInterventions,
  createIntervention,
  buildSummaryDraft,
  listStudentAttendanceIssues,
  adjustStudentAttendance,
  buildInterventionsReport,
  updateInterventionOutcome,
  requestInterventionReview,
  reviewIntervention,
  listDueFollowUps,
  CAUSE_CATEGORIES,
  INTERVENTION_OUTCOMES,
  OUTCOME_LABELS,
  REVIEW_STATUSES,
  REVIEW_STATUS_LABELS,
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

// Interventions-only summary report (downloadable as PDF on the client).
// Scoped staff see only interventions for students in their department/program.
router.get('/report', async (req, res) => {
  const { from = '', to = '', studentId, createdBy, causeCategory = '', search = '', programId, source = '', outcome = '', reviewStatus = '', dueFollowUp } = req.query;
  const report = await buildInterventionsReport({
    user: req.user,
    from, to, causeCategory, search, source, outcome, reviewStatus,
    dueFollowUp: dueFollowUp === '1' || dueFollowUp === 'true',
    studentId: studentId ? Number(studentId) : null,
    createdBy: createdBy ? Number(createdBy) : null,
    programId: programId ? Number(programId) : null,
  });
  res.json(report);
});

// Supervisor review inbox: interventions sent for review and awaiting a decision.
router.get('/review-inbox', async (req, res) => {
  const report = await buildInterventionsReport({ user: req.user, reviewStatus: 'pending' });
  res.json({
    items: report.interventions,
    summary: report.summary,
    reviewStatusLabels: report.reviewStatusLabels,
    outcomeLabels: report.outcomeLabels,
  });
});

// Vocabulary for outcome + review pickers.
router.get('/outcomes', (req, res) => {
  res.json({ outcomes: INTERVENTION_OUTCOMES, outcomeLabels: OUTCOME_LABELS, reviewStatuses: REVIEW_STATUSES, reviewStatusLabels: REVIEW_STATUS_LABELS });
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

// Follow-up queue: interventions whose follow-up date is due (and recurred cases).
router.get('/follow-up/due', async (req, res) => {
  const limit = Number(req.query.limit) || 50;
  const includeRecurred = req.query.recurred === '1' || req.query.recurred === 'true';
  const result = await listDueFollowUps({ user: req.user, limit, includeRecurred });
  res.json(result);
});

router.put('/:id/outcome', validate(schemas.interventionOutcome), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
  const result = await updateInterventionOutcome(id, req.body || {}, req.user);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json(result);
});

router.post('/:id/request-review', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
  const result = await requestInterventionReview(id, req.user);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json(result);
});

router.post('/:id/review', requireRole('admin'), validate(schemas.interventionReview), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
  const result = await reviewIntervention(id, req.body || {}, req.user);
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