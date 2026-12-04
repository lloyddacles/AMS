import { Router } from 'express';
import { get, all, run } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { logAudit } from '../services/audit.js';
import { isExcluded, exclusionsByEvent, includeStudents } from '../services/roster.js';
import { validate, schemas } from '../validate.js';
import { publicReadRateLimit, publicWriteRateLimit } from '../middleware/security.js';
import {
  classifyByTime,
  displayStatus,
  timeoutOpensAt,
  absentCutoff,
  formatTzTime,
  isAttendedStatus,
  isNonAttendingStudentStatus,
  studentStatusExcuseReason,
  todayInTz,
  eventPhase,
} from '../classify.js';
import { eventScopeFilter, studentScopeFilter } from '../services/academic.js';

const router = Router();

async function getScopedEvent(eventId, user) {
  const scope = eventScopeFilter(user, { eventAlias: '' });
  return get(`SELECT * FROM events WHERE id = ? ${scope.where}`, [eventId, ...scope.params]);
}

async function getScopedStudent(studentId, user) {
  const scope = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
  return get(
    `SELECT s.id, s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName,
            s.course, s.year_level AS yearLevel, s.section, s.status, s.department_id AS departmentId, s.program_id AS programId
     FROM students s
     LEFT JOIN programs p ON p.id = s.program_id
     LEFT JOIN departments d ON d.id = COALESCE(s.department_id, p.department_id)
     ${scope.join}
     WHERE s.id = ? ${scope.where}`,
    [studentId, ...scope.params]
  );
}

async function ensureAttendanceRecordAccessible(id, user) {
  const eScope = eventScopeFilter(user, { eventAlias: 'e' });
  const sScope = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
  return get(
    `SELECT a.id
     FROM attendance a
     JOIN events e ON e.id = a.event_id
     JOIN students s ON s.id = a.student_id
     LEFT JOIN programs p ON p.id = s.program_id
     LEFT JOIN departments d ON d.id = COALESCE(s.department_id, p.department_id)
     ${sScope.join}
     WHERE a.id = ? ${eScope.where} ${sScope.where}`,
    [id, ...eScope.params, ...sScope.params]
  );
}

const selectFields = `a.id, a.event_id AS eventId, a.student_id AS studentId, a.status,
  a.method, a.note, a.remark, a.checked_in_at AS checkedInAt, a.checked_out_at AS checkedOutAt,
  s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName,
  s.course, s.year_level AS yearLevel, s.section`;

const studentFields = `s.id AS studentId, s.student_no AS studentNo, s.first_name AS firstName,
  s.last_name AS lastName, s.course, s.year_level AS yearLevel, s.section`;

// Current time as a SQLite-style UTC timestamp.
function nowUtc() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

// Coerce a client-supplied scan time (ISO string or ms) into a SQLite UTC
// timestamp. Returns null when absent/invalid so the server clock is used.
function normalizeScannedAt(value) {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

// Clamp a client-generated idempotency key to a safe length.
function normalizeClientScanId(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return String(value).slice(0, 100);
}

function getAttendanceRow(id) {
  return get(
    `SELECT ${selectFields} FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.id = ?`,
    [id]
  );
}

const todayCols = `a.id, a.event_id AS eventId, a.student_id AS studentId, a.status, a.method,
  a.checked_in_at AS checkedInAt, a.checked_out_at AS checkedOutAt,
  s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName,
  e.name AS eventName, e.event_date AS eventDate, e.start_time AS startTime, e.end_time AS endTime`;

async function mapTodayCheckins(records) {
  return records.map((r) => ({
    id: r.id,
    eventId: r.eventId,
    eventName: r.eventName,
    studentId: r.studentId,
    studentNo: r.studentNo,
    firstName: r.firstName,
    lastName: r.lastName,
    method: r.method,
    checkedInAt: r.checkedInAt,
    checkedOutAt: r.checkedOutAt,
    classification: displayStatus(
      { event_date: r.eventDate, start_time: r.startTime, end_time: r.endTime },
      r
    ),
  }));
}

// Every time-in recorded today (across all of today's events), with the
// time-based classification applied.
async function todaysCheckins(date) {
  const records = await all(
    `SELECT ${todayCols}
     FROM attendance a
     JOIN students s ON s.id = a.student_id
     JOIN events e ON e.id = a.event_id
     WHERE e.event_date = ? AND a.checked_in_at IS NOT NULL
     ORDER BY a.checked_in_at DESC`,
    [date]
  );
  return mapTodayCheckins(records);
}

async function todaysCheckinsForEvent(eventId) {
  const records = await all(
    `SELECT ${todayCols}
     FROM attendance a
     JOIN students s ON s.id = a.student_id
     JOIN events e ON e.id = a.event_id
     WHERE e.id = ? AND a.checked_in_at IS NOT NULL
     ORDER BY a.checked_in_at DESC`,
    [eventId]
  );
  return mapTodayCheckins(records);
}

// Manual marking by staff. Only attended statuses get a time-in.
async function markManual({ eventId, studentId, status, note, userId, remark }) {
  const existing = await get('SELECT * FROM attendance WHERE event_id = ? AND student_id = ?', [eventId, studentId]);
  const checkedIn = isAttendedStatus(status) ? nowUtc() : null;
  if (existing) {
    await run(
      `UPDATE attendance SET status = ?, method = 'manual', note = ?, marked_by = ?, checked_in_at = ?, remark = ? WHERE id = ?`,
      [status, note ?? existing.note, userId ?? existing.marked_by, existing.checked_in_at || checkedIn,
       remark === undefined ? (existing.remark ?? null) : (remark || null), existing.id]
    );
    return { row: await getAttendanceRow(existing.id), duplicate: true };
  }
  const info = await run(
    `INSERT INTO attendance (event_id, student_id, status, method, note, marked_by, checked_in_at, remark)
     VALUES (?, ?, ?, 'manual', ?, ?, ?, ?)`,
    [eventId, studentId, status, note || null, userId || null, checkedIn, remark || null]
  );
  return { row: await getAttendanceRow(info.lastInsertRowid), duplicate: false };
}

// QR scanning alternates: first scan = time-in (early/on-time/late/absent by
// the clock), second scan = time-out (only when the end window is open).
//
// Offline sync support: when the client supplies `scannedAt` (the actual time on
// the scanning device) and/or `clientScanId`, the scan is idempotent and the
// recorded time reflects when the scan really happened rather than when it was
// uploaded. The time-out window guard is only enforced for live scans (no
// scannedAt) so queued scans are never lost.
async function applyScan({ eventId, studentId, method, userId, event, scannedAt, clientScanId }) {
  if (clientScanId) {
    const receipt = await get('SELECT attendance_id AS attendanceId, action FROM scan_receipts WHERE client_scan_id = ?', [
      clientScanId,
    ]);
    if (receipt) {
      return { row: await getAttendanceRow(receipt.attendanceId), action: receipt.action, idempotent: true };
    }
  }

  const student = await get('SELECT id, status FROM students WHERE id = ?', [studentId]);
  const statusExcuse = studentStatusExcuseReason(student?.status);
  const existing = await get('SELECT * FROM attendance WHERE event_id = ? AND student_id = ?', [eventId, studentId]);

  // Student status takes effect on all events: non-attending statuses are auto-excused.
  if (statusExcuse) {
    let id = existing?.id;
    if (existing) {
      await run(
        `UPDATE attendance SET status = 'excused', method = ?, marked_by = ?, note = ? WHERE id = ?`,
        [method || existing.method || 'auto', userId ?? existing.marked_by, statusExcuse, existing.id]
      );
      id = existing.id;
    } else {
      const info = await run(
        `INSERT INTO attendance (event_id, student_id, status, method, marked_by, note)
         VALUES (?, ?, 'excused', ?, ?, ?)`,
        [eventId, studentId, method || 'auto', userId || null, statusExcuse]
      );
      id = info.lastInsertRowid;
    }
    const row = await getAttendanceRow(id);
    const action = existing ? 'already-excused' : 'auto-excused';
    if (clientScanId) {
      await run(
        `INSERT INTO scan_receipts (client_scan_id, attendance_id, action) VALUES (?, ?, ?)
         ON CONFLICT(client_scan_id) DO NOTHING`,
        [clientScanId, row.id, action]
      );
    }
    return { row, action };
  }

  const at = scannedAt || nowUtc();

  let action;
  let id;
  if (!existing || (existing.method === 'auto' && !existing.checked_in_at)) {
    // Fresh scan, or upgrading an auto-generated absent row on a closed event.
    const status = classifyByTime(event, at) || 'present';
    if (existing) {
      await run(
        `UPDATE attendance SET status = ?, method = ?, marked_by = ?, checked_in_at = ? WHERE id = ?`,
        [status, method, userId ?? existing.marked_by, at, existing.id]
      );
      id = existing.id;
    } else {
      const info = await run(
        `INSERT INTO attendance (event_id, student_id, status, method, marked_by, checked_in_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [eventId, studentId, status, method, userId || null, at]
      );
      id = info.lastInsertRowid;
    }
    action = 'time-in';
  } else if (!existing.checked_out_at) {
    if (!scannedAt) {
      const opens = timeoutOpensAt(event);
      if (opens && new Date() < opens) {
        return { blocked: true, message: `Time-out opens at ${formatTzTime(opens)}.` };
      }
    }
    await run(
      `UPDATE attendance SET checked_out_at = ?, method = ?, marked_by = ? WHERE id = ?`,
      [at, method, userId ?? existing.marked_by, existing.id]
    );
    id = existing.id;
    action = 'time-out';
  } else {
    id = existing.id;
    action = 'already-complete';
  }

  const row = await getAttendanceRow(id);

  if (clientScanId) {
    await run(
      `INSERT INTO scan_receipts (client_scan_id, attendance_id, action) VALUES (?, ?, ?)
       ON CONFLICT(client_scan_id) DO NOTHING`,
      [clientScanId, row.id, action]
    );
  }

  return { row, action };
}

// Students off the event's attendee list cannot check in anywhere (live scan,
// offline sync and the public kiosk all hit this or the checks below).
const OFF_LIST_ERROR = 'Not on the attendee list for this event';

// Resolve a scanned token to a student, returning an error string when it does
// not match anything or the student does not attend this event (shared by the
// live, lookup and batch scan endpoints).

async function resolveScanTarget(event, qrToken, confirmValue) {
  const student = await get('SELECT * FROM students WHERE qr_token = ?', [resolveToken(qrToken)]);
  if (!student) return { error: 'Unrecognized QR code' };
  if (await isExcluded(event.id, student.id)) return { error: OFF_LIST_ERROR };
  if (event.require_student_confirm || confirmValue !== undefined) {
    if (!studentNoMatches(confirmValue, student.student_no)) {
      return { error: 'Student number confirmation did not match this QR code' };
    }
  }
  return { student };
}

function resolveToken(qrToken) {
  let token = String(qrToken || '').trim();
  const urlMatch = token.match(/[?&]token=([^&]+)/);
  if (urlMatch) token = decodeURIComponent(urlMatch[1]);
  return token;
}

function studentNoMatches(provided, expected) {
  const p = String(provided || '').trim().toLowerCase().replace(/\s+/g, '');
  const e = String(expected || '').trim().toLowerCase();
  if (!p) return false;
  if (p === e) return true;
  const digits = e.replace(/\D/g, '');
  return digits.length >= 4 && p === digits.slice(-4);
}

// ---- Public self check-in (student scans event QR and enters their student number) ----

// Public list of check-ins for a specific event (scoped by event check-in code).
router.get('/public/:code/checkins', publicReadRateLimit(), async (req, res) => {
  // Retired global path: /public/today/checkins (prevents cross-event student data exposure).
  if (req.params.code === 'today') {
    return res.status(410).json({ error: 'This endpoint is no longer available. Use the event-specific check-in list.' });
  }
  const event = await get('SELECT id, event_date AS eventDate FROM events WHERE checkin_code = ?', [req.params.code]);
  if (!event) return res.status(404).json({ error: 'Invalid or unknown check-in code' });
  const date = todayInTz();
  const records = await todaysCheckinsForEvent(event.id);
  res.json({
    date,
    eventId: event.id,
    count: records.length,
    students: records.map((r) => ({
      firstName: r.firstName,
      lastName: r.lastName,
      checkedInAt: r.checkedInAt,
      classification: r.classification,
      eventName: r.eventName,
    })),
  });
});

router.get('/public/:code', publicReadRateLimit(), async (req, res) => {
  const event = await get(
    'SELECT id, name, location, event_date AS eventDate, start_time AS startTime, end_time AS endTime, status FROM events WHERE checkin_code = ?',
    [req.params.code]
  );
  if (!event) return res.status(404).json({ error: 'Invalid or unknown check-in code' });
  res.json({ ...event, phase: eventPhase(event) });
});

router.post('/public/:code/checkin', publicWriteRateLimit(), async (req, res) => {
  const event = await get('SELECT * FROM events WHERE checkin_code = ?', [req.params.code]);
  if (!event) return res.status(404).json({ error: 'Invalid or unknown check-in code' });
  if (event.status !== 'active') return res.status(400).json({ error: 'Check-in for this event is closed' });
  const { studentNo } = req.body || {};
  if (!studentNo) return res.status(400).json({ error: 'Student number is required' });
  const student = await get('SELECT * FROM students WHERE student_no = ?', [String(studentNo).trim()]);
  if (!student) return res.status(404).json({ error: 'Student number not found. Please contact the organizer.' });
  if (await isExcluded(event.id, student.id)) {
    return res.status(400).json({ error: 'You are not on the attendee list for this event. Please contact the organizer.' });
  }
  const result = await applyScan({ eventId: event.id, studentId: student.id, method: 'self-qr', event });
  if (result.blocked) return res.status(400).json({ error: result.message });
  res.status(result.action === 'time-in' ? 201 : 200).json({ ...result.row, action: result.action });
});

router.use(requireAuth);

// Everyone who has checked in today across all of today's events.
router.get('/today', async (req, res) => {
  const date = todayInTz();
  const records = await todaysCheckins(date);
  res.json({ date, count: records.length, records });
});

// Full attendance view for an event: every student, classified. Students with
// no time-in are marked absent once the absence window (start + 60 min) passes.
router.get('/event/:eventId', async (req, res) => {
  const event = await getScopedEvent(req.params.eventId, req.user);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  const records = await all(
    `SELECT ${selectFields} FROM attendance a JOIN students s ON s.id = a.student_id WHERE a.event_id = ?`,
    [req.params.eventId]
  );
  const byStudent = new Map(records.map((r) => [r.studentId, r]));
  const sScope = studentScopeFilter(req.user, { studentAlias: 's', programAlias: 'p_scope' });
  const students = await all(
    `SELECT s.id AS studentId, s.student_no AS studentNo, s.first_name AS firstName,
            s.last_name AS lastName, s.course, s.year_level AS yearLevel, s.section, s.status AS studentStatus
     FROM students s
     LEFT JOIN programs p ON p.id = s.program_id
     LEFT JOIN departments d ON d.id = COALESCE(s.department_id, p.department_id)
     ${sScope.join}
     WHERE 1=1 ${sScope.where}
     ORDER BY s.last_name COLLATE NOCASE, s.first_name COLLATE NOCASE`,
    sScope.params
  );
  const cutoff = absentCutoff(event);
  const windowPassed = cutoff ? new Date() > cutoff : false;
  const excluded = (await exclusionsByEvent([event.id])).get(event.id) || new Set();
  const rows = students.map((s) => {
    if (excluded.has(s.studentId)) {
      return {
        id: null,
        eventId: event.id,
        studentId: s.studentId,
        status: null,
        method: null,
        note: null,
        checkedInAt: null,
        checkedOutAt: null,
        studentNo: s.studentNo,
        firstName: s.firstName,
        lastName: s.lastName,
        course: s.course,
        yearLevel: s.yearLevel,
        section: s.section,
        attending: false,
        classification: null,
      };
    }
    const r = byStudent.get(s.studentId);
    const excuse = studentStatusExcuseReason(s.studentStatus);
    if (excuse) {
      const base = r || {
        id: null,
        eventId: event.id,
        studentId: s.studentId,
        method: null,
        checkedInAt: null,
        checkedOutAt: null,
      };
      return {
        ...base,
        id: r?.id || null,
        eventId: event.id,
        studentId: s.studentId,
        status: 'excused',
        method: r?.method || 'auto',
        note: excuse,
        checkedInAt: r?.checkedInAt || null,
        checkedOutAt: r?.checkedOutAt || null,
        studentNo: s.studentNo,
        firstName: s.firstName,
        lastName: s.lastName,
        course: s.course,
        yearLevel: s.yearLevel,
        section: s.section,
        attending: true,
        classification: 'excused',
        autoExcused: true,
      };
    }
    if (r) return { ...r, attending: true, classification: displayStatus(event, r) };
    return {
      id: null,
      eventId: event.id,
      studentId: s.studentId,
      status: null,
      method: null,
      note: null,
      checkedInAt: null,
      checkedOutAt: null,
      studentNo: s.studentNo,
      firstName: s.firstName,
      lastName: s.lastName,
      course: s.course,
      yearLevel: s.yearLevel,
      section: s.section,
      attending: true,
      classification: windowPassed ? 'absent' : null,
    };
  });
  res.json(rows);
});

// Resolve a scanned QR for the scanner UI (preview before committing).
router.post('/lookup', validate(schemas.scanLookup), async (req, res) => {
  const { eventId, qrToken } = req.body;
  const event = await getScopedEvent(eventId, req.user);
  if (!event) return res.status(404).json({ error: 'Event not found' });

  const raw = await get(
    `SELECT id, student_no AS studentNo, first_name AS firstName, last_name AS lastName,
            course, year_level AS yearLevel, section
     FROM students WHERE qr_token = ?`,
    [resolveToken(qrToken)]
  );
  if (!raw) return res.status(404).json({ error: 'Unrecognized QR code' });
  const student = await getScopedStudent(raw.id, req.user);
  if (!student) return res.status(404).json({ error: 'Unrecognized QR code' });
  if (await isExcluded(event.id, student.id)) return res.status(400).json({ error: OFF_LIST_ERROR });

  const existing = await get(
    'SELECT * FROM attendance WHERE event_id = ? AND student_id = ?',
    [eventId, student.id]
  );
  const statusExcuse = studentStatusExcuseReason(student.status);

  let nextAction = !existing ? 'time-in' : (!existing.checked_out_at ? 'time-out' : 'already-complete');
  let plannedStatus = null;
  let windowBlocked = false;
  let windowMessage = '';
  if (statusExcuse) {
    nextAction = (existing && existing.status === 'excused') ? 'already-excused' : 'auto-excused';
    plannedStatus = 'excused';
  } else if (nextAction === 'time-in') {
    plannedStatus = classifyByTime(event, nowUtc()) || 'present';
  } else if (nextAction === 'time-out') {
    const opens = timeoutOpensAt(event);
    if (opens && new Date() < opens) {
      windowBlocked = true;
      windowMessage = `Time-out opens at ${formatTzTime(opens)}.`;
    }
  }

  res.json({
    student,
    requireStudentConfirm: !!event.require_student_confirm,
    eventClosed: event.status !== 'active',
    alreadyCheckedIn: !!existing,
    checkedInAt: existing?.checked_in_at || null,
    checkedOutAt: existing?.checked_out_at || null,
    classification: statusExcuse ? 'excused' : (existing ? displayStatus(event, existing) : null),
    nextAction,
    plannedStatus,
    windowBlocked,
    windowMessage,
    timeoutOpensAt: formatTzTime(timeoutOpensAt(event)),
    startTime: event.start_time || null,
    endTime: event.end_time || null,
    attendance: existing || null,
    autoExcused: !!statusExcuse,
    statusReason: statusExcuse || null,
  });
});

// QR scan check-in: the scanned QR text is the student's qr_token.
router.post('/scan', validate(schemas.scan), async (req, res) => {
  const { eventId, qrToken, confirmValue, scannedAt, clientScanId } = req.body;
  const event = await getScopedEvent(eventId, req.user);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  if (event.status !== 'active' && !scannedAt) {
    return res.status(400).json({ error: 'Check-in for this event is closed' });
  }

  const target = await resolveScanTarget(event, qrToken, confirmValue);
  if (target.error) return res.status(target.error === 'Unrecognized QR code' ? 404 : 400).json({ error: target.error });
  const scopedStudent = await getScopedStudent(target.student.id, req.user);
  if (!scopedStudent) return res.status(404).json({ error: 'Unrecognized QR code' });

  const result = await applyScan({
    eventId: event.id,
    studentId: target.student.id,
    method: 'qr',
    userId: req.user.id,
    event,
    scannedAt: normalizeScannedAt(scannedAt),
    clientScanId: normalizeClientScanId(clientScanId),
  });
  if (result.blocked) return res.status(400).json({ error: result.message });
  res.status(result.action === 'time-in' ? 201 : 200).json({ ...result.row, action: result.action, idempotent: !!result.idempotent });
});

// Batch sync for scans that were recorded while offline. Each item is
// independently idempotent (via clientScanId) and uses the device timestamp, so
// retries are safe and the recorded time reflects when the scan happened.
router.post('/scan/batch', validate(schemas.scanBatch), async (req, res) => {
  const { scans } = req.body;

  const results = [];
  let synced = 0;
  for (const item of scans) {
    const clientScanId = normalizeClientScanId(item?.clientScanId);
    try {
      const event = await getScopedEvent(item?.eventId, req.user);
      if (!event) {
        results.push({ clientScanId, ok: false, error: 'Event not found' });
        continue;
      }
      const target = await resolveScanTarget(event, item?.qrToken, item?.confirmValue);
      if (target.error) {
        results.push({ clientScanId, ok: false, error: target.error });
        continue;
      }
      const scopedStudent = await getScopedStudent(target.student.id, req.user);
      if (!scopedStudent) {
        results.push({ clientScanId, ok: false, error: 'Unrecognized QR code' });
        continue;
      }
      const result = await applyScan({
        eventId: event.id,
        studentId: target.student.id,
        method: 'qr',
        userId: req.user.id,
        event,
        scannedAt: normalizeScannedAt(item?.scannedAt),
        clientScanId,
      });
      if (result.blocked) {
        results.push({ clientScanId, ok: false, error: result.message });
        continue;
      }
      synced += 1;
      results.push({
        clientScanId,
        ok: true,
        action: result.action,
        attendanceId: result.row.id,
        studentId: result.row.studentId,
        studentNo: result.row.studentNo,
        firstName: result.row.firstName,
        lastName: result.row.lastName,
      });
    } catch {
      results.push({ clientScanId, ok: false, error: 'Failed to sync scan' });
    }
  }

  if (synced) {
    await logAudit({
      user: req.user,
      action: 'attendance.sync',
      entity: 'attendance',
      entityId: null,
      detail: `Synced ${synced}/${scans.length} offline scan(s)`,
    });
  }

  res.json({ synced, total: scans.length, results });
});

// Manual mark / update by student id
router.post('/', validate(schemas.manualAttendance), async (req, res) => {
  const { eventId, studentId, status = 'present', note, remark } = req.body;
  const event = await getScopedEvent(eventId, req.user);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  const student = await getScopedStudent(studentId, req.user);
  if (!student) return res.status(404).json({ error: 'Student not found' });

  const forcedReason = studentStatusExcuseReason(student.status);
  const finalStatus = forcedReason ? 'excused' : status;
  const finalNote = forcedReason || note;
  if (finalStatus === 'excused' && !String(finalNote || '').trim()) {
    return res.status(400).json({ error: 'A reason is required when marking a student excused' });
  }

  // Marking a student by hand puts them back on the attendee list.
  let readded = false;
  if (await isExcluded(event.id, studentId)) {
    await includeStudents({ eventId: event.id, studentIds: [studentId] });
    readded = true;
  }
  const { row, duplicate } = await markManual({ eventId, studentId, status: finalStatus, note: finalNote, userId: req.user.id, remark });
  const rowWithNote = forcedReason ? { ...row, status: 'excused', note: forcedReason } : row;
  await logAudit({
    user: req.user,
    action: 'attendance.mark',
    entity: 'attendance',
    entityId: row.id,
    detail: `${row.studentNo} ${row.lastName}, ${row.firstName} · ${rowWithNote.status}${rowWithNote.note ? ` · ${rowWithNote.note}` : ''}${readded ? ' · added to attendee list' : ''}${forcedReason ? ' · auto by student status' : ''}`,
  });
  res.status(duplicate ? 200 : 201).json({ ...rowWithNote, duplicate, autoExcused: !!forcedReason });
});

// Bulk mark attendance for selected students or all remaining (active event manual actions).
router.post('/bulk', validate(schemas.attendanceBulk), async (req, res) => {
  const { eventId, action, studentIds = [], status, note } = req.body || {};
  const event = await getScopedEvent(eventId, req.user);
  if (!event) return res.status(404).json({ error: 'Event not found' });
  if (event.status !== 'active') {
    return res.status(400).json({ error: 'Bulk attendance actions are available only for active events. Close/reopen as needed.' });
  }

  const requestedIds = [...new Set((Array.isArray(studentIds) ? studentIds : []).map(Number).filter(Number.isFinite))];
  const sScope = studentScopeFilter(req.user, { studentAlias: 's', programAlias: 'p_scope' });
  const scopedStudents = await all(
    `SELECT s.id, s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName, s.status
     FROM students s
     LEFT JOIN programs p ON p.id = s.program_id
     LEFT JOIN departments d ON d.id = COALESCE(s.department_id, p.department_id)
     ${sScope.join}
     WHERE 1=1 ${sScope.where}`,
    sScope.params
  );
  const scopedById = new Map(scopedStudents.map((s) => [Number(s.id), s]));

  const excluded = (await exclusionsByEvent([event.id])).get(event.id) || new Set();
  const records = await all('SELECT id, student_id AS studentId, status, checked_in_at AS checkedInAt FROM attendance WHERE event_id = ?', [event.id]);
  const recByStudent = new Map(records.map((r) => [Number(r.studentId), r]));

  let targetIds = [];
  let finalStatus = status || 'present';
  let finalNote = note;

  if (action === 'mark-remaining-absent') {
    finalStatus = 'absent';
    targetIds = scopedStudents
      .filter((s) => !excluded.has(Number(s.id)))
      .filter((s) => {
        const r = recByStudent.get(Number(s.id));
        if (studentStatusExcuseReason(s.status)) return true; // will be forced excused
        if (!r) return true;
        // treat pending/no checked-in auto-absent-like as remaining; keep attended/excused records
        if (isAttendedStatus(r.status)) return false;
        if (String(r.status) === 'excused') return false;
        // absent/manual records can be re-marked absent/no-op
        return true;
      })
      .map((s) => Number(s.id));
  } else if (action === 'excuse-selected' || action === 'mark') {
    if (!requestedIds.length) return res.status(400).json({ error: 'Select at least one student' });
    targetIds = requestedIds.filter((sid) => scopedById.has(sid));
    if (action === 'excuse-selected') finalStatus = 'excused';
    if (!finalStatus) return res.status(400).json({ error: 'Status is required' });
  } else {
    return res.status(400).json({ error: 'Unsupported bulk action' });
  }

  if (finalStatus === 'excused' && !String(finalNote || '').trim()) {
    // allow empty note for forced student-status excusals handled per-student; require for manual excuse
    // but if all targeted are forced excused this would be fine; we'll validate per student below
  }

  let updated = 0;
  let skipped = 0;
  const readded = [];
  for (const sid of targetIds) {
    const student = scopedById.get(sid);
    if (!student) { skipped++; continue; }
    const forcedReason = studentStatusExcuseReason(student.status);
    const applyStatus = forcedReason ? 'excused' : finalStatus;
    const applyNote = forcedReason || finalNote || null;
    if (applyStatus === 'excused' && !String(applyNote || '').trim()) {
      skipped++;
      continue;
    }

    // follow single-mark behavior: marking puts excluded student back on attendee list
    if (excluded.has(sid)) {
      await includeStudents({ eventId: event.id, studentIds: [sid] });
      excluded.delete(sid);
      readded.push(sid);
    }

    await markManual({ eventId: event.id, studentId: sid, status: applyStatus, note: applyNote, userId: req.user.id });
    updated++;
  }

  await logAudit({
    user: req.user,
    action: 'attendance.bulk-mark',
    entity: 'event',
    entityId: String(event.id),
    detail: `${action} · ${updated} updated${skipped ? `, ${skipped} skipped` : ''}${readded.length ? `, ${readded.length} re-added to attendee list` : ''}`,
  });

  res.json({ ok: true, action, eventId: event.id, updated, skipped, readded: readded.length });
});

router.put('/:id', validate(schemas.attendanceUpdate), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
  const accessible = await ensureAttendanceRecordAccessible(id, req.user);
  if (!accessible) return res.status(404).json({ error: 'Attendance record not found' });
  const existing = await get('SELECT * FROM attendance WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Attendance record not found' });
  const { status, note, remark } = req.body;
  const student = await get('SELECT status FROM students WHERE id = ?', [existing.student_id]);
  const forcedReason = studentStatusExcuseReason(student?.status);
  const nextStatus = forcedReason ? 'excused' : (status ?? existing.status);
  const nextNote = forcedReason || (note === undefined ? existing.note : note);
  const nextRemark = remark === undefined ? (existing.remark ?? null) : (remark || null);
  if (nextStatus === 'excused' && !String(nextNote || '').trim()) {
    return res.status(400).json({ error: 'A reason is required when marking a student excused' });
  }
  const before = await getAttendanceRow(req.params.id);
  await run("UPDATE attendance SET status = ?, note = ?, remark = ?, method = 'manual' WHERE id = ?", [
    nextStatus,
    nextNote,
    nextRemark,
    id,
  ]);
  const row = await getAttendanceRow(id);
  await logAudit({
    user: req.user,
    action: 'attendance.update',
    entity: 'attendance',
    entityId: row.id,
    detail: `${row.studentNo} ${row.lastName}, ${row.firstName} · ${before.status} → ${row.status}`,
  });
  res.json(row);
});

router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
  const accessible = await ensureAttendanceRecordAccessible(id, req.user);
  if (!accessible) return res.status(404).json({ error: 'Attendance record not found' });
  const before = await getAttendanceRow(id);
  const info = await run('DELETE FROM attendance WHERE id = ?', [id]);
  if (!info.changes) return res.status(404).json({ error: 'Attendance record not found' });
  if (before) {
    await logAudit({
      user: req.user,
      action: 'attendance.delete',
      entity: 'attendance',
      entityId: id,
      detail: `${before.studentNo} ${before.lastName}, ${before.firstName} · ${before.status}`,
    });
  }
  res.json({ ok: true });
});

export default router;
