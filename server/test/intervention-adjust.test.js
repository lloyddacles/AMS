import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

let app;
let db;
let adminToken;

function rm(file) { try { fs.unlinkSync(file); } catch {} }

beforeAll(async () => {
  const dbFile = './data/test-intervention-adjust.sqlite';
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

async function mkStudent(studentNo) {
  const res = await request(app)
    .post('/api/students')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ studentNo, firstName: 'Ana', lastName: 'Reyes' });
  expect(res.status).toBe(201);
  return res.body;
}

async function mkPastEvent(name) {
  const res = await request(app)
    .post('/api/events')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name, eventDate: '2020-01-02', startTime: '08:00', endTime: '10:00', status: 'closed' });
  expect(res.status).toBe(201);
  return res.body;
}

describe('Intervention attendance adjustment', () => {
  let student;
  let evAbsent; // no attendance row -> unmarked absence
  let evLate;   // explicit late record

  it('sets up a student with an absence and a late', async () => {
    student = await mkStudent('INT-001');
    evAbsent = await mkPastEvent('Session A');
    evLate = await mkPastEvent('Session B');
    // explicit late record on evLate
    const mark = await request(app)
      .post('/api/attendance')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ eventId: evLate.id, studentId: student.id, status: 'late' });
    expect([200, 201]).toContain(mark.status);
  });

  it('lists absence/lates occurrences and totals', async () => {
    const res = await request(app)
      .get(`/api/interventions/student/${student.id}/attendance-issues`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.totals.absent).toBe(1);
    expect(res.body.totals.late).toBe(1);
    expect(res.body.defaultRemark).toBe('Passed after intervention');
    expect(res.body.issues.length).toBe(2);
    const kinds = res.body.issues.map((i) => i.kind).sort();
    expect(kinds).toEqual(['absent', 'late']);
    const absentIssue = res.body.issues.find((i) => i.kind === 'absent');
    expect(absentIssue.hasRecord).toBe(false); // unmarked absence
  });

  it('rejects conversion without eventIds or all', async () => {
    const res = await request(app)
      .post(`/api/interventions/student/${student.id}/adjust-attendance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ remark: 'Passed after intervention' });
    expect(res.status).toBe(400);
  });

  it('requires authentication', async () => {
    const res = await request(app).get(`/api/interventions/student/${student.id}/attendance-issues`);
    expect(res.status).toBe(401);
  });

  it('converts ALL absences/lates to present with a special remark', async () => {
    const res = await request(app)
      .post(`/api/interventions/student/${student.id}/adjust-attendance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ all: true, remark: 'Passed after intervention', note: 'Student submitted activities' });
    expect(res.status).toBe(200);
    expect(res.body.appliedStatus).toBe('present');
    expect(res.body.convertedCount).toBe(2);
    expect(res.body.totalsBefore.absent).toBe(1);
    expect(res.body.totalsBefore.late).toBe(1);
    expect(res.body.totalsAfter.absent).toBe(0);
    expect(res.body.totalsAfter.late).toBe(0);

    // persisted in DB
    const rows = await db.all('SELECT status, remark, method FROM attendance WHERE student_id = ? ORDER BY event_id', [student.id]);
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(r.status).toBe('present');
      expect(r.remark).toBe('Passed after intervention');
      expect(r.method).toBe('manual');
    }
  });

  it('no longer lists anything to adjust and counts dropped', async () => {
    const res = await request(app)
      .get(`/api/interventions/student/${student.id}/attendance-issues`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.issues.length).toBe(0);
    expect(res.body.totals.absent).toBe(0);
    expect(res.body.totals.late).toBe(0);
  });
});

describe('Subset conversion', () => {
  let student;
  let ev1;
  let ev2;

  it('sets up two absences', async () => {
    student = await mkStudent('INT-002');
    ev1 = await mkPastEvent('S1');
    ev2 = await mkPastEvent('S2');
  });

  it('converts only the selected event, reducing counts by one', async () => {
    const before = await request(app)
      .get(`/api/interventions/student/${student.id}/attendance-issues`)
      .set('Authorization', `Bearer ${adminToken}`);
    const beforeAbsent = before.body.totals.absent;
    expect(beforeAbsent).toBeGreaterThanOrEqual(2);

    const res = await request(app)
      .post(`/api/interventions/student/${student.id}/adjust-attendance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ eventIds: [ev1.id], kinds: ['absent'] });
    expect(res.status).toBe(200);
    expect(res.body.convertedCount).toBe(1);
    expect(res.body.remark).toBe('Passed after intervention'); // default
    expect(res.body.totalsAfter.absent).toBe(beforeAbsent - 1);

    // the converted event is no longer listed; the other absence remains
    const after = await request(app)
      .get(`/api/interventions/student/${student.id}/attendance-issues`)
      .set('Authorization', `Bearer ${adminToken}`);
    const ids = after.body.issues.map((i) => i.eventId);
    expect(ids).not.toContain(ev1.id);
    expect(ids).toContain(ev2.id);
  });

  it('allows editing remark on a single attendance record', async () => {
    const rec = await db.get('SELECT id FROM attendance WHERE student_id = ? AND event_id = ?', [student.id, ev1.id]);
    expect(rec).toBeTruthy();
    const set = await request(app)
      .put(`/api/attendance/${rec.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ remark: 'Activities submitted' });
    expect(set.status).toBe(200);
    expect(set.body.remark).toBe('Activities submitted');

    // status-only edit keeps the remark
    const statusOnly = await request(app)
      .put(`/api/attendance/${rec.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'on-time' });
    expect(statusOnly.body.remark).toBe('Activities submitted');

    // explicit clear
    const cleared = await request(app)
      .put(`/api/attendance/${rec.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ remark: '' });
    expect(cleared.body.remark).toBeNull();
  });

  it('records an audit log entry', async () => {
    const rows = await db.all("SELECT action, detail FROM audit_log WHERE action = 'intervention.adjust_attendance' ORDER BY id DESC LIMIT 1");
    expect(rows.length).toBe(1);
    expect(rows[0].detail).toContain('present');
  });
});

describe('Interventions-only summary report', () => {
  let student;

  it('sets up a student and recorded interventions', async () => {
    student = await mkStudent('INT-REP-1');
    const ev = await mkPastEvent('Report Session');

    // recorded proof intervention
    const rec = await request(app)
      .post('/api/interventions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ studentId: student.id, interventionDate: '2024-05-01', causeCategory: 'Medical Issues', actionTaken: 'Met with student; medical note provided.', causeDetails: 'Sick' });
    expect(rec.status).toBe(201);

    // attendance adjustment (auto-documents an intervention proof record)
    const adj = await request(app)
      .post(`/api/interventions/student/${student.id}/adjust-attendance`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ eventIds: [ev.id], kinds: ['absent'], remark: 'Passed after intervention', note: 'Submitted activities' });
    expect(adj.status).toBe(200);
    expect(adj.body.adjustmentInterventionId).toBeTruthy();
  });

  it('returns interventions-only data with summary', async () => {
    const res = await request(app)
      .get('/api/interventions/report')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.interventions)).toBe(true);
    expect(res.body.interventions.length).toBeGreaterThanOrEqual(2);
    expect(res.body.summary.totalInterventions).toBe(res.body.interventions.length);
    expect(res.body.summary.distinctStudents).toBeGreaterThanOrEqual(1);

    // interventions-only: every row is an intervention record
    for (const i of res.body.interventions) {
      expect(i.actionTaken).toBeTruthy();
      expect(i.studentId).toBeTruthy();
    }
    // includes the recorded proof + the attendance adjustment source
    const sources = new Set(res.body.interventions.map((i) => i.source));
    expect(sources.has('recorded')).toBe(true);
    expect(sources.has('attendance-adjustment')).toBe(true);
  });

  it('filters by student and date range', async () => {
    const res = await request(app)
      .get(`/api/interventions/report?studentId=${student.id}&from=2024-01-01&to=2024-12-31`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    // from/to=2024 filters out the 2024-05 recorded one? it's in range; adjustment is today (2026) -> excluded
    for (const i of res.body.interventions) expect(i.studentId).toBe(student.id);
    expect(res.body.interventions.every((i) => i.interventionDate >= '2024-01-01' && i.interventionDate <= '2024-12-31')).toBe(true);
  });

  it('filters to attendance adjustments only', async () => {
    const res = await request(app)
      .get(`/api/interventions/report?studentId=${student.id}&source=attendance-adjustment`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.interventions.length).toBeGreaterThanOrEqual(1);
    expect(res.body.interventions.every((i) => i.source === 'attendance-adjustment')).toBe(true);
  });

  it('requires authentication', async () => {
    const res = await request(app).get('/api/interventions/report');
    expect(res.status).toBe(401);
  });
});
