import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

let app;
let adminToken;

function rm(file) { try { fs.unlinkSync(file); } catch {} }

beforeAll(async () => {
  const dbFile = './data/test-user-course-scope.sqlite';
  rm(dbFile);
  process.env.JWT_SECRET = 'test-secret-that-is-long-enough';
  process.env.NODE_ENV = 'test';
  process.env.TURSO_DATABASE_URL = `file:${dbFile}`;
  vi.resetModules();
  app = (await import('../src/app.js')).default;
  const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123' });
  expect(res.status).toBe(200);
  adminToken = res.body.token;
});

async function login(username, password) {
  const res = await request(app).post('/api/auth/login').send({ username, password });
  expect(res.status).toBe(200);
  return res.body.token;
}

async function mkStaff(username, fields = {}) {
  const res = await request(app).post('/api/users').set('Authorization', `Bearer ${adminToken}`)
    .send({ username, name: username, password: 'staffpass123', role: 'staff', ...fields });
  expect(res.status).toBe(201);
  return login(username, 'staffpass123');
}

async function mkStudent(studentNo, firstName, lastName, fields = {}) {
  const res = await request(app).post('/api/students').set('Authorization', `Bearer ${adminToken}`)
    .send({ studentNo, firstName, lastName, ...fields });
  expect(res.status).toBe(201);
  return res.body;
}

describe('Per-user course restriction', () => {
  let deptA, progA;
  let studentX, studentY, studentZ;
  let staffProgramCourseToken, staffDeptCourseToken, staffCourseOnlyToken;

  it('sets up departments, program, students, scoped staff', async () => {
    const acad = await request(app).get('/api/academic/structure').set('Authorization', `Bearer ${adminToken}`);
    deptA = acad.body.departments[0];
    progA = (acad.body.programs || []).find((p) => p.departmentId === deptA.id);

    studentX = await mkStudent('CRSX', 'X', 'Student', { programId: progA?.id || null, course: 'Course Alpha', });
    studentY = await mkStudent('CRSY', 'Y', 'Student', { programId: progA?.id || null, course: 'Course Beta' });
    studentZ = await mkStudent('CRSZ', 'Z', 'Student', { programId: progA?.id || null, course: 'Course Alpha' });

    staffProgramCourseToken = await mkStaff('course_prog_staff', { departmentId: deptA.id, programId: progA?.id || null, course: 'Course Alpha' });
    staffDeptCourseToken = await mkStaff('course_dept_staff', { departmentId: deptA.id, course: 'Course Alpha' });
    staffCourseOnlyToken = await mkStaff('course_only_staff', { course: 'Course Alpha' });
  });

  it('program + course staff see only matching course within program', async () => {
    const res = await request(app).get('/api/students').set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect(res.status).toBe(200);
    const ids = res.body.map((s) => s.id);
    expect(ids).toContain(studentX.id);
    expect(ids).toContain(studentZ.id);
    expect(ids).not.toContain(studentY.id); // same program, other course hidden
  });

  it('department + course staff see only matching course within department', async () => {
    const res = await request(app).get('/api/students').set('Authorization', `Bearer ${staffDeptCourseToken}`);
    const ids = res.body.map((s) => s.id);
    expect(ids).toContain(studentX.id);
    expect(ids).not.toContain(studentY.id);
  });

  it('course-only staff see only matching course', async () => {
    const res = await request(app).get('/api/students').set('Authorization', `Bearer ${staffCourseOnlyToken}`);
    const ids = res.body.map((s) => s.id);
    expect(ids).toContain(studentX.id);
    expect(ids).not.toContain(studentY.id);
  });

  it('course matching is case/space insensitive', async () => {
    const token = await mkStaff('course_case_staff', { course: '  course alpha  ' });
    const res = await request(app).get('/api/students').set('Authorization', `Bearer ${token}`);
    const ids = res.body.map((s) => s.id);
    expect(ids).toContain(studentX.id);
    expect(ids).not.toContain(studentY.id);
  });

  it('reports + interventions restricted to course', async () => {
    const reports = await request(app).get('/api/reports/overview').set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect(reports.status).toBe(200);
    const ids = (reports.body.students || []).map((s) => s.id);
    expect(ids).toContain(studentX.id);
    expect(ids).not.toContain(studentY.id);

    const flagged = await request(app).get('/api/interventions/flagged').set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect(flagged.status).toBe(200);
    expect(JSON.stringify(flagged.body)).not.toContain(studentY.studentNo);
  });

  it('cross-course access by ID blocked', async () => {
    const getY = await request(app).get(`/api/students/${studentY.id}`).set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect(getY.status).toBe(404);
    const intY = await request(app).get(`/api/interventions/student/${studentY.id}`).set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect([403, 404]).toContain(intY.status);
    const attY = await request(app).get(`/api/interventions/student/${studentY.id}/attendance-issues`).set('Authorization', `Bearer ${staffProgramCourseToken}`);
    expect([403, 404]).toContain(attY.status);
  });

  it('cross-course creation blocked; in-course allowed', async () => {
    // out-of-course student create
    const bad = await request(app).post('/api/students').set('Authorization', `Bearer ${staffProgramCourseToken}`)
      .send({ studentNo: 'CRSBAD', firstName: 'No', lastName: 'No', programId: progA?.id || null, course: 'Course Beta' });
    expect(bad.status).toBe(403);

    // in-course create
    const ok = await request(app).post('/api/students').set('Authorization', `Bearer ${staffProgramCourseToken}`)
      .send({ studentNo: 'CRSOK', firstName: 'Ok', lastName: 'Ok', programId: progA?.id || null, course: 'Course Alpha' });
    expect(ok.status).toBe(201);
  });

  it('admin unaffected + user.course round-trips + can be updated/cleared', async () => {
    const me = await request(app).get('/api/users').set('Authorization', `Bearer ${adminToken}`);
    const rec = me.body.find((u) => u.username === 'course_prog_staff');
    expect(rec.course).toBe('Course Alpha');

    const upd = await request(app).put(`/api/users/${rec.id}`).set('Authorization', `Bearer ${adminToken}`).send({ course: 'Course Beta' });
    expect(upd.status).toBe(200);
    expect(upd.body.course).toBe('Course Beta');

    const clr = await request(app).put(`/api/users/${rec.id}`).set('Authorization', `Bearer ${adminToken}`).send({ course: '' });
    expect(clr.body.course).toBeNull();

    const adminList = await request(app).get('/api/students').set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.body.length).toBeGreaterThanOrEqual(4);
  });
});
