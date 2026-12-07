import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

let app;
let db;
let adminToken;

function rm(file) { try { fs.unlinkSync(file); } catch {} }

beforeAll(async () => {
  const dbFile = './data/test-intervention-outcome.sqlite';
  rm(dbFile);
  process.env.JWT_SECRET = 'test-secret-that-is-long-enough';
  process.env.NODE_ENV = 'test';
  process.env.TURSO_DATABASE_URL = `file:${dbFile}`;
  vi.resetModules();
  app = (await import('../src/app.js')).default;
  db = await import('../src/db.js');
  const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
  expect(res.status).toBe(200);
  adminToken = res.body.token;
});

async function login(username, password) {
  const res = await request(app).post('/api/auth/login').send({ username, password });
  expect(res.status).toBe(200);
  return res.body.token;
}

async function mkStudent(studentNo) {
  const res = await request(app).post('/api/students').set('Authorization', `Bearer ${adminToken}`)
    .send({ studentNo, firstName: 'Ana', lastName: 'Reyes' });
  expect(res.status).toBe(201);
  return res.body;
}

const today = () => new Date().toISOString().slice(0, 10);
const yesterday = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);

describe('Intervention outcome + follow-up + supervisor review', () => {
  let student;
  let interventionId;

  it('creates an intervention with pending outcome + no review', async () => {
    student = await mkStudent('OUT-001');
    const res = await request(app).post('/api/interventions').set('Authorization', `Bearer ${adminToken}`)
      .send({ studentId: student.id, interventionDate: yesterday(), actionTaken: 'Met with student.', causeCategory: 'Other' });
    expect(res.status).toBe(201);
    interventionId = res.body.intervention.id;
    expect(res.body.intervention.outcome).toBe('pending');
    expect(res.body.intervention.reviewStatus).toBe('not_requested');
    expect(Number(res.body.intervention.followUpDone)).toBe(0);
  });

  it('rejects invalid outcome', async () => {
    const res = await request(app).put(`/api/interventions/${interventionId}/outcome`).set('Authorization', `Bearer ${adminToken}`)
      .send({ outcome: 'bogus' });
    expect(res.status).toBe(400);
  });

  it('sets outcome + schedules follow-up', async () => {
    const res = await request(app).put(`/api/interventions/${interventionId}/outcome`).set('Authorization', `Bearer ${adminToken}`)
      .send({ outcome: 'passed_after_intervention', followUpDate: today(), followUpNotes: 'Recheck next week' });
    expect(res.status).toBe(200);
    expect(res.body.intervention.outcome).toBe('passed_after_intervention');
    expect(res.body.intervention.followUpDate).toBe(today());
    expect(res.body.intervention.followUpNotes).toBe('Recheck next week');
  });

  it('lists due follow-ups', async () => {
    const res = await request(app).get('/api/interventions/follow-up/due').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.items.some((i) => i.id === interventionId)).toBe(true);
  });

  it('removes from due list when follow-up done', async () => {
    const res = await request(app).put(`/api/interventions/${interventionId}/outcome`).set('Authorization', `Bearer ${adminToken}`)
      .send({ followUpDone: true });
    expect(res.status).toBe(200);
    expect(Number(res.body.intervention.followUpDone)).toBe(1);
    // outcome unchanged
    expect(res.body.intervention.outcome).toBe('passed_after_intervention');

    const due = await request(app).get('/api/interventions/follow-up/due').set('Authorization', `Bearer ${adminToken}`);
    expect(due.body.items.some((i) => i.id === interventionId)).toBe(false);
  });

  it('invalid follow-up date rejected', async () => {
    const res = await request(app).put(`/api/interventions/${interventionId}/outcome`).set('Authorization', `Bearer ${adminToken}`)
      .send({ followUpDate: 'not-a-date' });
    expect(res.status).toBe(400);
  });

  it('supervisor review: request + approve + changes_requested', async () => {
    const reqRev = await request(app).post(`/api/interventions/${interventionId}/request-review`).set('Authorization', `Bearer ${adminToken}`);
    expect(reqRev.status).toBe(200);
    expect(reqRev.body.intervention.reviewStatus).toBe('pending');

    const approve = await request(app).post(`/api/interventions/${interventionId}/review`).set('Authorization', `Bearer ${adminToken}`)
      .send({ reviewStatus: 'approved', reviewerComments: 'Good documentation.' });
    expect(approve.status).toBe(200);
    expect(approve.body.intervention.reviewStatus).toBe('approved');
    expect(approve.body.intervention.reviewerComments).toBe('Good documentation.');
    expect(approve.body.intervention.reviewedAt).toBeTruthy();

    const changes = await request(app).post(`/api/interventions/${interventionId}/review`).set('Authorization', `Bearer ${adminToken}`)
      .send({ reviewStatus: 'changes_requested' }); // comments required
    expect(changes.status).toBe(400);

    const changes2 = await request(app).post(`/api/interventions/${interventionId}/review`).set('Authorization', `Bearer ${adminToken}`)
      .send({ reviewStatus: 'changes_requested', reviewerComments: 'Add proof.' });
    expect(changes2.status).toBe(200);
    expect(changes2.body.intervention.reviewStatus).toBe('changes_requested');
  });

  it('review requires admin', async () => {
    // create scoped staff
    const acad = await request(app).get('/api/academic/structure').set('Authorization', `Bearer ${adminToken}`);
    const deptA = acad.body.departments[0];
    const mkStaff = await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'out_staff', name: 'Staff', password: 'staffpass123', role: 'staff', departmentId: deptA.id });
    expect(mkStaff.status).toBe(201);
    const staffToken = await login('out_staff', 'staffpass123');
    const res = await request(app).post(`/api/interventions/${interventionId}/review`).set('Authorization', `Bearer ${staffToken}`)
      .send({ reviewStatus: 'approved' });
    expect(res.status).toBe(403);
  });

  it('report includes outcome + review + follow-up + summary, filters by outcome', async () => {
    const res = await request(app).get('/api/interventions/report').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const i = res.body.interventions.find((x) => x.id === interventionId);
    expect(i).toBeTruthy();
    expect(i.outcome).toBe('passed_after_intervention');
    expect(i.reviewStatus).toBe('changes_requested');
    expect(i.reviewerComments).toBe('Add proof.');
    expect(i.reviewedByName).toBeTruthy();
    expect(res.body.summary.byOutcome.passed_after_intervention).toBeGreaterThanOrEqual(1);
    expect(res.body.summary.byReviewStatus.changes_requested).toBeGreaterThanOrEqual(1);
    expect(res.body.outcomes).toContain('passed_after_intervention');
    expect(res.body.outcomeLabels.passed_after_intervention).toBe('Passed after intervention');

    const filtered = await request(app).get('/api/interventions/report?outcome=not_worked').set('Authorization', `Bearer ${adminToken}`);
    expect(filtered.body.interventions.some((x) => x.id === interventionId)).toBe(false);
  });

  it('audit log records outcome + review', async () => {
    const rows = await db.all("SELECT action FROM audit_log WHERE entity_id = ? AND action LIKE 'intervention.%'", [String(student.id)]);
    const actions = rows.map((r) => r.action);
    expect(actions).toContain('intervention.outcome');
    expect(actions).toContain('intervention.review_requested');
    expect(actions).toContain('intervention.review');
  });
});

describe('Auto adjustment marks outcome + recurrence', () => {
  let student;
  let ev;

  it('sets up student + past event', async () => {
    student = await mkStudent('OUT-002');
    const res = await request(app).post('/api/events').set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Session', eventDate: '2020-01-02', startTime: '08:00', endTime: '10:00', status: 'closed' });
    expect(res.status).toBe(201);
    ev = res.body;
  });

  it('adjust-attendance creates outcome=passed_after_intervention', async () => {
    const adj = await request(app).post(`/api/interventions/student/${student.id}/adjust-attendance`).set('Authorization', `Bearer ${adminToken}`)
      .send({ eventIds: [ev.id], kinds: ['absent'], remark: 'Passed after intervention' });
    expect(adj.status).toBe(200);
    const adjustmentInterventionId = adj.body.adjustmentInterventionId;
    expect(adjustmentInterventionId).toBeTruthy();

    const hist = await request(app).get(`/api/interventions/student/${student.id}`).set('Authorization', `Bearer ${adminToken}`);
    const rec = hist.body.interventions.find((i) => i.id === adjustmentInterventionId);
    expect(rec.outcome).toBe('passed_after_intervention');
    expect(rec.source).toBeUndefined(); // listInterventions shape; source is on report
  });

  it('recurrence scan runs and returns recurrence fields', async () => {
    const hist = await request(app).get(`/api/interventions/student/${student.id}`).set('Authorization', `Bearer ${adminToken}`);
    const rec = hist.body.interventions.find((i) => i.outcome === 'passed_after_intervention');
    expect(rec).toBeTruthy();
    expect(rec.recurredCount).toBe(0); // nothing new after intervention date... (event was converted)
    expect(Array.isArray(rec.recurred)).toBe(true);
  });
});

describe('Recurrence detection', () => {
  let student;
  let interventionId;

  it('flags new absences after a passed intervention', async () => {
    student = await mkStudent('OUT-003');
    const rec = await request(app).post('/api/interventions').set('Authorization', `Bearer ${adminToken}`)
      .send({ studentId: student.id, interventionDate: yesterday(), actionTaken: 'Agreed recovery plan.', causeCategory: 'Other' });
    interventionId = rec.body.intervention.id;
    await request(app).put(`/api/interventions/${interventionId}/outcome`).set('Authorization', `Bearer ${adminToken}`)
      .send({ outcome: 'passed_after_intervention' });

    // new event today (cutoff passed, no attendance for student)
    const evRes = await request(app).post('/api/events').set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Later session', eventDate: today(), startTime: '00:00', endTime: '23:59', status: 'active' });
    expect(evRes.status).toBe(201);
    // NOTE: event created with no exclusions; student is expected; event past start
    // force cutoff passed
    await db.run('UPDATE events SET start_time = ? WHERE id = ?', ['00:00', evRes.body.id]);

    const hist = await request(app).get(`/api/interventions/student/${student.id}`).set('Authorization', `Bearer ${adminToken}`);
    const i = hist.body.interventions.find((x) => x.id === interventionId);
    expect(i.recurredCount).toBeGreaterThanOrEqual(1);
    expect(i.suggestedOutcome).toBe('not_worked');
  });

  it('follow-up queue recurred mode finds it', async () => {
    const res = await request(app).get('/api/interventions/follow-up/due?recurred=1').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const hit = res.body.items.find((x) => x.id === interventionId);
    expect(hit).toBeTruthy();
    expect(hit.kind).toBe('recurred');
  });
});

describe('Report filters for review + follow-up', () => {
  it('filters reviewStatus + dueFollowUp', async () => {
    const anyReview = await request(app).get('/api/interventions/report?reviewStatus=approved').set('Authorization', `Bearer ${adminToken}`);
    expect(anyReview.status).toBe(200);
    expect(anyReview.body.interventions.every((i) => i.reviewStatus === 'approved')).toBe(true);
    const due = await request(app).get('/api/interventions/report?dueFollowUp=1').set('Authorization', `Bearer ${adminToken}`);
    expect(due.status).toBe(200);
    for (const i of due.body.interventions) {
      expect(i.followUpDone).toBe(0);
      expect(i.followUpDate).toBeTruthy();
    }
  });
});

describe('Recurrence auto-set not_worked', () => {
  it('auto-marks passed intervention as not_worked when recurrence found', async () => {
    const student2 = await mkStudent('OUT-004');
    const rec = await request(app).post('/api/interventions').set('Authorization', `Bearer ${adminToken}`)
      .send({ studentId: student2.id, interventionDate: yesterday(), actionTaken: 'Recovery plan.', causeCategory: 'Other' });
    const id = rec.body.intervention.id;
    await request(app).put(`/api/interventions/${id}/outcome`).set('Authorization', `Bearer ${adminToken}`).send({ outcome: 'passed_after_intervention' });

    const evRes = await request(app).post('/api/events').set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Recur event', eventDate: today(), startTime: '00:00', endTime: '23:59', status: 'active' });
    expect(evRes.status).toBe(201);

    const before = await request(app).get(`/api/interventions/student/${student2.id}`).set('Authorization', `Bearer ${adminToken}`);
    expect(before.body.interventions.find((i) => i.id === id).outcome).toBe('passed_after_intervention');

    // run recurrence checks
    await request(app).get('/api/interventions/follow-up/due?recurred=1').set('Authorization', `Bearer ${adminToken}`);

    const after = await request(app).get(`/api/interventions/student/${student2.id}`).set('Authorization', `Bearer ${adminToken}`);
    expect(after.body.interventions.find((i) => i.id === id).outcome).toBe('not_worked');
  });
});

describe('Review inbox', () => {
  it('lists pending reviews; approve clears inbox', async () => {
    const s = await mkStudent('OUT-005');
    const rec = await request(app).post('/api/interventions').set('Authorization', `Bearer ${adminToken}`)
      .send({ studentId: s.id, interventionDate: today(), actionTaken: 'Documented.', causeCategory: 'Other' });
    const id = rec.body.intervention.id;
    await request(app).post(`/api/interventions/${id}/request-review`).set('Authorization', `Bearer ${adminToken}`);

    let inbox = await request(app).get('/api/interventions/review-inbox').set('Authorization', `Bearer ${adminToken}`);
    expect(inbox.status).toBe(200);
    expect(inbox.body.items.some((i) => i.id === id)).toBe(true);
    expect(inbox.body.items.every((i) => i.reviewStatus === 'pending')).toBe(true);

    await request(app).post(`/api/interventions/${id}/review`).set('Authorization', `Bearer ${adminToken}`).send({ reviewStatus: 'approved' });
    inbox = await request(app).get('/api/interventions/review-inbox').set('Authorization', `Bearer ${adminToken}`);
    expect(inbox.body.items.some((i) => i.id === id)).toBe(false);
  });
});
