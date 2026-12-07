import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

let app;
let db;
let adminToken;

function rm(file) { try { fs.unlinkSync(file); } catch {} }

beforeAll(async () => {
  const dbFile = './data/test-intervention-staff-scope.sqlite';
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

describe('Staff interventions scoped to department/program', () => {
  let staffAToken;
  let staffBToken;
  let deptA;
  let deptB;
  let progA;
  let progB;
  let studentA;
  let studentB;
  let eventA;
  let eventB;

  it('sets up two departments/programs with scoped staff + students', async () => {
    const acad = await request(app).get('/api/academic/structure').set('Authorization', `Bearer ${adminToken}`);
    deptA = acad.body.departments[0];
    deptB = acad.body.departments[1] || acad.body.departments[0];
    progA = (acad.body.programs || []).find((p) => p.departmentId === deptA.id) || null;
    progB = (acad.body.programs || []).find((p) => p.departmentId === deptB.id) || progA;

    const mkStaff = async (username, departmentId, programId) => {
      const res = await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`)
        .send({ username, name: username, password: 'staffpass123', role: 'staff', departmentId, programId: programId || null });
      expect(res.status).toBe(201);
      return login(username, 'staffpass123');
    };
    staffAToken = await mkStaff('int_staff_a', deptA.id, progA?.id);
    staffBToken = await mkStaff('int_staff_b', deptB.id, progB?.id);

    const mkStudent = async (studentNo, firstName, lastName, departmentId, programId, course) => {
      const res = await request(app).post('/api/students').set('Authorization', `Bearer ${adminToken}`)
        .send({ studentNo, firstName, lastName, programId: programId || null, course: course || '' });
      expect(res.status).toBe(201);
      return res.body;
    };
    studentA = await mkStudent('INTA1', 'Ana', 'Alpha', deptA.id, progA?.id, progA?.name);
    studentB = await mkStudent('INTB1', 'Ben', 'Beta', deptB.id, progB?.id, progB?.name);

    const today = new Date().toISOString().slice(0, 10);
    const mkEvent = async (name, departmentId, programId) => {
      const res = await request(app).post('/api/events').set('Authorization', `Bearer ${adminToken}`)
        .send({ name, eventDate: today, startTime: '00:00', endTime: '23:59', status: 'active', departmentId, programId: programId || null });
      expect(res.status).toBe(201);
      return res.body;
    };
    eventA = await mkEvent('A intervention event', deptA.id, progA?.id);
    eventB = await mkEvent('B intervention event', deptB.id, progB?.id);
  });

  it('staff (non-admin) can open reports + interventions restricted to own scope', async () => {
    const reports = await request(app).get('/api/reports/overview').set('Authorization', `Bearer ${staffAToken}`);
    expect(reports.status).toBe(200);
    const ids = (reports.body.students || []).map((s) => s.id);
    expect(ids).toContain(studentA.id);
    expect(ids).not.toContain(studentB.id);

    const flagged = await request(app).get('/api/interventions/flagged').set('Authorization', `Bearer ${staffAToken}`);
    expect(flagged.status).toBe(200);

    const pdf = await request(app).get('/api/interventions/report').set('Authorization', `Bearer ${staffAToken}`);
    expect(pdf.status).toBe(200);
  });

  it('staff can create intervention + adjust attendance for in-scope student', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const rec = await request(app).post('/api/interventions').set('Authorization', `Bearer ${staffAToken}`)
      .send({ studentId: studentA.id, interventionDate: today, actionTaken: 'Met with student; submitted activities reviewed.', causeCategory: 'Other' });
    expect(rec.status).toBe(201);

    const issues = await request(app).get(`/api/interventions/student/${studentA.id}/attendance-issues`).set('Authorization', `Bearer ${staffAToken}`);
    expect(issues.status).toBe(200);

    // convert any in-scope absences/lates to present + remark
    const adj = await request(app).post(`/api/interventions/student/${studentA.id}/adjust-attendance`).set('Authorization', `Bearer ${staffAToken}`)
      .send({ all: true, remark: 'Passed after intervention', note: 'Submitted activities' });
    expect(adj.status).toBe(200);
    expect(adj.body.appliedStatus).toBe('present');
  });

  it('staff cannot see or act on cross-scope students', async () => {
    const hist = await request(app).get(`/api/interventions/student/${studentB.id}`).set('Authorization', `Bearer ${staffAToken}`);
    expect([403, 404]).toContain(hist.status);

    const issues = await request(app).get(`/api/interventions/student/${studentB.id}/attendance-issues`).set('Authorization', `Bearer ${staffAToken}`);
    expect([403, 404]).toContain(issues.status);

    const today = new Date().toISOString().slice(0, 10);
    const rec = await request(app).post('/api/interventions').set('Authorization', `Bearer ${staffAToken}`)
      .send({ studentId: studentB.id, interventionDate: today, actionTaken: 'Cross-scope attempt', causeCategory: 'Other' });
    expect([400, 403, 404]).toContain(rec.status);

    const adj = await request(app).post(`/api/interventions/student/${studentB.id}/adjust-attendance`).set('Authorization', `Bearer ${staffAToken}`)
      .send({ all: true });
    expect([400, 403, 404]).toContain(adj.status);
  });

  it('interventions report only includes in-scope students', async () => {
    const res = await request(app).get('/api/interventions/report').set('Authorization', `Bearer ${staffAToken}`);
    expect(res.status).toBe(200);
    const studentIds = (res.body.interventions || []).map((i) => i.studentId);
    expect(studentIds).toContain(studentA.id);
    expect(studentIds).not.toContain(studentB.id);
    const payload = JSON.stringify(res.body);
    expect(payload).not.toContain(studentB.studentNo);
  });

  it('staff B cannot see staff A scoped students in reports', async () => {
    const res = await request(app).get('/api/interventions/report').set('Authorization', `Bearer ${staffBToken}`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(studentA.studentNo);
  });
});
