import { all, get, run } from '../db.js';
import { buildRiskModel } from './risk.js';
import { buildOverview } from './reports.js';
import { logAudit } from './audit.js';
import { studentScopeFilter } from './academic.js';
import { absentCutoff, displayStatus, studentStatusExcuseReason, todayInTz } from '../classify.js';
import { exclusionsByEvent } from './roster.js';
import { refreshClosedSummary } from './eventSummary.js';

// Default special remark applied when an absence/lates is converted to present
// after a student complies (e.g. submits activities) or an intervention works.
export const DEFAULT_INTERVENTION_REMARK = 'Passed after intervention';

// Suggested remarks for attendance adjusted after an intervention.
export const INTERVENTION_REMARK_SUGGESTIONS = [
  'Passed after intervention',
  'Activities submitted',
  'Complied after reminder',
  'Excused after intervention',
  'Attendance corrected after review',
];

// Statuses that can be reduced/converted to present after an intervention.
export const ADJUSTABLE_ISSUE_KINDS = ['absent', 'late'];

// Intervention outcome tracking: did it work?
export const INTERVENTION_OUTCOMES = [
  'pending',
  'passed_after_intervention',
  'complied_activities',
  'not_worked',
  'referred',
  'no_show',
];

export const OUTCOME_LABELS = {
  pending: 'Pending',
  passed_after_intervention: 'Passed after intervention',
  complied_activities: 'Complied (activities submitted)',
  not_worked: 'Intervention did not work',
  referred: 'Referred to another office',
  no_show: 'Student no-show',
};

export const REVIEW_STATUSES = ['not_requested', 'pending', 'approved', 'changes_requested'];

export const REVIEW_STATUS_LABELS = {
  not_requested: 'Not requested',
  pending: 'Pending review',
  approved: 'Approved',
  changes_requested: 'Changes requested',
};

export const CAUSE_CATEGORIES = [
  'Medical Issues',
  'Family Problems',
  'Financial Concerns',
  'Personal/Emotional Issues',
  'Academic Difficulties',
  'Transportation Issues',
  'Bullying/Safety Concerns',
  'Other',
];

export const FLAG_RULES = {
  consecutiveAbsences: 3,
  consecutiveLates: 3,
  totalAbsences: 5,
  totalLates: 5,
  combinedAbsenceLate: 8,
};

const RISK_EXEMPT_STATUSES = new Set(['Deceased', 'Dropped', 'LOA']);

function studentName(s) {
  return `${s.lastName || ''}, ${s.firstName || ''}`.replace(/^,\s*/, '').trim() || s.studentNo || 'Student';
}

export function computeInterventionFlags(raw = {}) {
  const absent = Number(raw.absent || 0);
  const late = Number(raw.late || 0);
  const streak = Number(raw.streak || 0);
  const lateStreak = Number(raw.lateStreak || 0);
  const total = Number(raw.total || 0);
  const triggers = [];
  if (streak >= FLAG_RULES.consecutiveAbsences) {
    triggers.push({ code: 'consecutive_absences', label: `${streak} consecutive absences`, priority: 'High' });
  }
  if (lateStreak >= FLAG_RULES.consecutiveLates) {
    triggers.push({ code: 'consecutive_lates', label: `${lateStreak} consecutive lates`, priority: 'High' });
  }
  if (absent >= FLAG_RULES.totalAbsences) {
    triggers.push({ code: 'accumulated_absences', label: `${absent} total absences`, priority: absent >= 8 ? 'High' : 'Medium' });
  }
  if (late >= FLAG_RULES.totalLates) {
    triggers.push({ code: 'accumulated_lates', label: `${late} total lates`, priority: late >= 8 ? 'High' : 'Medium' });
  }
  if (absent + late >= FLAG_RULES.combinedAbsenceLate && !triggers.some((t) => t.code === 'accumulated_absences' || t.code === 'accumulated_lates')) {
    triggers.push({ code: 'accumulated_absence_late', label: `${absent + late} combined absences/lates`, priority: 'Medium' });
  }
  const flagged = triggers.length > 0;
  const priority = triggers.some((t) => t.priority === 'High') ? 'High' : triggers.length ? 'Medium' : 'Low';
  return { flagged, priority, triggers, totals: { absent, late, streak, lateStreak, expected: total } };
}

function issuePhrase(flags = {}) {
  const t = flags?.triggers || [];
  const hasAbs = t.some((x) => x.code === 'consecutive_absences' || x.code === 'accumulated_absences' || x.code === 'accumulated_absence_late');
  const hasLate = t.some((x) => x.code === 'consecutive_lates' || x.code === 'accumulated_lates' || x.code === 'accumulated_absence_late');
  if (hasAbs && hasLate) return 'many absences and times being late';
  if (hasAbs) return 'many absences';
  if (hasLate) return 'being late many times';
  return 'attendance concerns';
}

export function suggestCauseDetails({ flags, causeCategory, student } = {}) {
  const first = student?.firstName || 'The student';
  const issue = issuePhrase(flags);
  const baseByCategory = {
    'Medical Issues': `${first} may be feeling sick or has health problems that make it hard to attend or come on time. Please check if there is a medical note or if the student needs health support.`,
    'Family Problems': `${first} may be facing family concerns at home that affect attendance. Please talk kindly with the student to understand the situation and what support is needed.`,
    'Financial Concerns': `${first} may have money or allowance problems that affect going to school or coming on time. Please check if the student needs support or referral to available help.`,
    'Personal/Emotional Issues': `${first} may be feeling stressed, sad, or worried, which can affect attendance. Please check how the student is doing and offer support or referral if needed.`,
    'Academic Difficulties': `${first} may be having a hard time with schoolwork, which can affect motivation to attend. Please check if the student needs tutoring, guidance, or teacher support.`,
    'Transportation Issues': `${first} may have trouble with transportation or travel going to school, causing absences or lateness. Please ask about travel problems and possible solutions.`,
    'Bullying/Safety Concerns': `${first} may feel unsafe or uncomfortable at school, which can affect attendance. Please check the student's safety and refer to the proper school office if needed.`,
    'Other': `${first} may have other personal reasons affecting attendance. Please talk with the student to better understand the cause and needed support.`,
  };
  const base = baseByCategory[String(causeCategory || '').trim()] || `${first} is showing ${issue}. The exact reason is not yet clear. Please talk with the student (and guardian if needed) to understand what is causing this.`;
  return base;
}

export function suggestInterventionAction({ flags, causeCategory, student } = {}) {
  const issue = issuePhrase(flags);
  const t = flags?.triggers || [];
  const severe = t.some((x) => x.priority === 'High') || Number(flags?.totals?.streak || 0) >= 3 || Number(flags?.totals?.lateStreak || 0) >= 3;
  const cat = String(causeCategory || '').trim();
  const steps = [];
  steps.push(`Talked with the student about ${issue} and listened to their concerns in simple and clear words.`);
  if (cat === 'Medical Issues') steps.push('Asked for a medical note if available and discussed how the student can catch up after absences.');
  else if (cat === 'Family Problems') steps.push('Discussed family-related concerns and offered understanding, support, and follow-up.');
  else if (cat === 'Financial Concerns') steps.push('Discussed money-related concerns and checked possible school support or referrals.');
  else if (cat === 'Personal/Emotional Issues') steps.push('Checked the student’s well-being and offered guidance or referral for emotional support.');
  else if (cat === 'Academic Difficulties') steps.push('Discussed school difficulties and planned support such as extra help, reminders, or teacher check-ins.');
  else if (cat === 'Transportation Issues') steps.push('Discussed travel problems and agreed on practical ways to come to school on time.');
  else if (cat === 'Bullying/Safety Concerns') steps.push('Checked safety concerns, reassured the student, and referred the concern to the proper school office for support.');
  else steps.push('Asked about possible reasons (health, family, travel, personal, or school concerns) and noted what the student shared.');
  if (severe) steps.push('Explained why regular attendance is important and set a clear plan to improve attendance.');
  steps.push('Informed/reminded that CARES or the proper school office can help if the problem continues, and scheduled a follow-up check.');
  return steps.join(' ');
}

export function generateInterventionSummary({ student, flags, causeCategory, causeDetails, actionTaken, interventionDate, recordedBy }) {
  const name = studentName(student || {});
  const no = student?.studentNo ? ` (${student.studentNo})` : '';
  const course = [student?.course, student?.yearLevel, student?.section].filter(Boolean).join(' · ');
  const trig = (flags?.triggers || []).map((t) => t.label);
  const totals = flags?.totals || {};
  const parts = [];
  parts.push(`Intervention Summary for ${name}${no}${course ? ` — ${course}` : ''}.`);
  if (interventionDate) parts.push(`Date of intervention: ${interventionDate}.`);
  if (trig.length) {
    parts.push(`Reason for intervention/flag: ${trig.join('; ')}.`);
  } else {
    parts.push('Reason for intervention/flag: attendance concern requiring follow-up.');
  }
  const statBits = [];
  if (Number.isFinite(totals.expected) && totals.expected > 0) statBits.push(`${totals.expected} expected event(s)`);
  if (Number.isFinite(totals.absent)) statBits.push(`${totals.absent} absence(s)`);
  if (Number.isFinite(totals.late)) statBits.push(`${totals.late} late(s)`);
  if (Number.isFinite(totals.streak) && totals.streak > 0) statBits.push(`${totals.streak} consecutive absence(s)`);
  if (Number.isFinite(totals.lateStreak) && totals.lateStreak > 0) statBits.push(`${totals.lateStreak} consecutive late(s)`);
  if (statBits.length) parts.push(`Attendance snapshot: ${statBits.join(', ')}.`);
  if (causeCategory || causeDetails) {
    const cause = [causeCategory || 'Unspecified cause', causeDetails].filter(Boolean).join(' — ');
    parts.push(`Identified/possible cause: ${cause}.`);
  }
  if (actionTaken) {
    parts.push(`Intervention/action taken (proof): ${actionTaken}`);
    if (!/[.!?]$/.test(String(actionTaken).trim())) parts[parts.length - 1] += '.';
  }
  parts.push('Recommended follow-up: continue monitoring attendance, coordinate with the student/guardian as needed, and refer to CARES/support services if concerns persist.');
  if (recordedBy) parts.push(`Recorded by: ${recordedBy}.`);
  parts.push('Note: This summary is system-generated from recorded attendance and intervention details to support documentation; verify student context before formal reporting.');
  return parts.join(' ');
}

async function latestInterventionMap(studentIds = []) {
  if (!studentIds.length) return new Map();
  const placeholders = studentIds.map(() => '?').join(',');
  const rows = await all(
    `SELECT i.*
     FROM student_interventions i
     WHERE i.student_id IN (${placeholders})
     ORDER BY i.intervention_date DESC, i.created_at DESC, i.id DESC`,
    studentIds
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.student_id)) {
      map.set(r.student_id, {
        id: r.id,
        interventionDate: r.intervention_date,
        causeCategory: r.cause_category || '',
        actionTaken: r.action_taken || '',
        summary: r.summary || '',
        status: r.status || 'recorded',
        createdAt: r.created_at,
        outcome: r.outcome || 'pending',
        followUpDate: r.follow_up_date || null,
        followUpDone: Number(r.follow_up_done) ? 1 : 0,
        followUpNotes: r.follow_up_notes || '',
        reviewStatus: r.review_status || 'not_requested',
      });
    }
  }
  return map;
}

export async function listFlaggedForIntervention({ search = '', course = '', user = null, programId = null } = {}) {
  const [model, overview] = await Promise.all([buildRiskModel({ user, programId }), buildOverview({ search, course, user, programId })]);
  const ovById = new Map((overview.students || []).map((s) => [s.id, s]));
  const ids = [];
  const base = [];
  for (const s of model.students || []) {
    if (RISK_EXEMPT_STATUSES.has(String(s.status || '').trim())) continue;
    const ov = ovById.get(s.id) || {};
    const flags = computeInterventionFlags(s.raw || {});
    const atRiskByRate = Number(ov.expected || s.raw?.total || 0) > 0 && Number(ov.rate || 0) < 75;
    if (!flags.flagged && !atRiskByRate) continue;
    if (!flags.flagged && atRiskByRate) {
      flags.flagged = true;
      flags.priority = 'Medium';
      flags.triggers.push({ code: 'low_rate', label: `Below 75% attendance (${ov.rate || 0}%)`, priority: 'Medium' });
    }
    ids.push(s.id);
    base.push({ s, ov, flags });
  }
  const latestMap = await latestInterventionMap(ids);
  const students = base.map(({ s, ov, flags }) => ({
    id: s.id,
    studentNo: s.studentNo,
    firstName: s.firstName,
    lastName: s.lastName,
    name: studentName(s),
    course: s.course || ov.course || '',
    yearLevel: s.yearLevel || ov.yearLevel || '',
    status: s.status || ov.status || 'Active',
    rate: Number(ov.rate || 0),
    attended: Number(ov.attended ?? s.raw?.attended ?? 0),
    expected: Number(ov.expected ?? s.raw?.total ?? 0),
    absent: Number(s.raw?.absent || 0),
    late: Number(s.raw?.late || 0),
    excused: Number(s.raw?.excused || 0),
    streak: Number(s.raw?.streak || 0),
    lateStreak: Number(s.raw?.lateStreak || 0),
    risk: s.risk,
    riskLevel: s.riskLevel,
    flags,
    latestIntervention: latestMap.get(s.id) || null,
  })).sort((a, b) => {
    const pr = { High: 3, Medium: 2, Low: 1 };
    return (pr[b.flags.priority] || 0) - (pr[a.flags.priority] || 0) || b.risk - a.risk || a.rate - b.rate;
  });
  return { students, causeCategories: CAUSE_CATEGORIES, rules: FLAG_RULES, generatedAt: new Date().toISOString() };
}

async function getScopedStudentBasic(studentId, user) {
  const scope = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
  return get(
    `SELECT s.id, s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName, s.course, s.year_level AS yearLevel, s.section, s.status,
            s.program_id AS programId, s.department_id AS departmentId
     FROM students s
     LEFT JOIN programs p ON p.id = s.program_id
     LEFT JOIN departments d ON d.id = COALESCE(s.department_id, p.department_id)
     ${scope.join}
     WHERE s.id = ? ${scope.where}`,
    [studentId, ...scope.params]
  );
}

export async function listInterventions(studentId, { user = null } = {}) {
  const student = await getScopedStudentBasic(studentId, user);
  if (!student) return null;
  const interventions = await all(
    `SELECT id, student_id AS studentId, intervention_date AS interventionDate, flagged_triggers AS flaggedTriggers,
            cause_category AS causeCategory, cause_details AS causeDetails, action_taken AS actionTaken,
            summary, status, created_by AS createdBy, created_by_name AS createdByName, created_at AS createdAt, updated_at AS updatedAt,
            outcome, follow_up_date AS followUpDate, COALESCE(follow_up_done, 0) AS followUpDone, follow_up_notes AS followUpNotes,
            COALESCE(review_status, 'not_requested') AS reviewStatus, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt, reviewer_comments AS reviewerComments,
            (SELECT u.name FROM users u WHERE u.id = student_interventions.reviewed_by) AS reviewedByName
     FROM student_interventions WHERE student_id = ? ORDER BY intervention_date DESC, created_at DESC, id DESC`,
    [studentId]
  );
  // Recurrence: currently absent/lates occurrences on events after each intervention date.
  const currentIssues = await recurrenceForStudent(studentId, user);
  const enriched = interventions.map((i) => {
    const recurred = currentIssues.filter((x) => String(x.eventDate || '') > String(i.interventionDate || ''));
    return {
      ...i,
      followUpDone: Number(i.followUpDone) ? 1 : 0,
      recurredCount: recurred.length,
      recurred: recurred.slice(0, 5),
      // Hint, not an automatic status change.
      suggestedOutcome: recurred.length && i.outcome === 'passed_after_intervention' ? 'not_worked' : i.outcome,
    };
  });
  return {
    student,
    interventions: enriched,
    outcomes: INTERVENTION_OUTCOMES,
    outcomeLabels: OUTCOME_LABELS,
    reviewStatuses: REVIEW_STATUSES,
    reviewStatusLabels: REVIEW_STATUS_LABELS,
  };
}

function normalizeDateOrNull(value) {
  const s = String(value || '').trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

export async function createIntervention({ studentId, interventionDate, causeCategory, causeDetails, actionTaken, status, flaggedTriggers, outcome, followUpDate, followUpDone, followUpNotes }, user) {
  const student = await getScopedStudentBasic(studentId, user);
  if (!student) return { error: 'Student not found', status: 404 };
  const action = String(actionTaken || '').trim();
  if (!action) return { error: 'Please describe the intervention/action taken as proof.', status: 400 };
  const date = String(interventionDate || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
  const category = CAUSE_CATEGORIES.includes(String(causeCategory || '').trim()) ? String(causeCategory).trim() : (String(causeCategory || '').trim() || null);
  const details = String(causeDetails || '').trim() || null;
  const outcomeValue = INTERVENTION_OUTCOMES.includes(String(outcome || '').trim()) ? String(outcome).trim() : 'pending';
  const followUpDateValue = normalizeDateOrNull(followUpDate);

  // Compute flags for context/summary
  let flags = { triggers: [], totals: {} };
  try {
    const model = await buildRiskModel({ user });
    const r = model.byStudent.get(Number(studentId));
    if (r) flags = computeInterventionFlags(r.raw || {});
  } catch {
    // ignore
  }
  const triggersText = flaggedTriggers ? String(flaggedTriggers) : (flags.triggers || []).map((t) => t.label).join('; ');
  const recordedBy = user?.name || user?.username || 'Staff';
  const summary = generateInterventionSummary({
    student,
    flags,
    causeCategory: category,
    causeDetails: details,
    actionTaken: action,
    interventionDate: date,
    recordedBy,
  });

  const info = await run(
    `INSERT INTO student_interventions (student_id, intervention_date, flagged_triggers, cause_category, cause_details, action_taken, summary, status, created_by, created_by_name, outcome, follow_up_date, follow_up_done, follow_up_notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [student.id, date, triggersText || null, category, details, action, summary, String(status || 'recorded'), user?.id || null, recordedBy,
     outcomeValue, followUpDateValue, followUpDone ? 1 : 0, String(followUpNotes || '').trim() || null]
  );
  const row = await get(
    `SELECT id, student_id AS studentId, intervention_date AS interventionDate, flagged_triggers AS flaggedTriggers,
            cause_category AS causeCategory, cause_details AS causeDetails, action_taken AS actionTaken,
            summary, status, created_by AS createdBy, created_by_name AS createdByName, created_at AS createdAt, updated_at AS updatedAt,
            outcome, follow_up_date AS followUpDate, COALESCE(follow_up_done, 0) AS followUpDone, follow_up_notes AS followUpNotes,
            COALESCE(review_status, 'not_requested') AS reviewStatus, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt, reviewer_comments AS reviewerComments,
            (SELECT u.name FROM users u WHERE u.id = student_interventions.reviewed_by) AS reviewedByName
     FROM student_interventions WHERE id = ?`,
    [info.lastInsertRowid]
  );
  await logAudit({
    user,
    action: 'intervention.create',
    entity: 'student',
    entityId: String(student.id),
    detail: `${studentName(student)} · ${category || 'Cause unspecified'} · ${date}`,
  });
  return { intervention: row, summary };
}

export async function buildSummaryDraft(studentId, { causeCategory, causeDetails, actionTaken, interventionDate } = {}, user = null) {
  const student = await getScopedStudentBasic(studentId, user);
  if (!student) return null;
  let flags = { triggers: [], totals: {} };
  try {
    const model = await buildRiskModel({ user });
    const r = model.byStudent.get(Number(studentId));
    if (r) flags = computeInterventionFlags(r.raw || {});
  } catch {
    // ignore
  }
  const suggestedCauseDetails = suggestCauseDetails({ flags, causeCategory, student });
  const suggestedAction = suggestInterventionAction({ flags, causeCategory, student });
  const summary = generateInterventionSummary({
    student,
    flags,
    causeCategory,
    causeDetails: (causeDetails && String(causeDetails).trim()) ? causeDetails : suggestedCauseDetails,
    actionTaken: (actionTaken && String(actionTaken).trim()) ? actionTaken : suggestedAction,
    interventionDate: interventionDate || new Date().toISOString().slice(0, 10),
    recordedBy: 'Staff',
  });
  return { student, flags, summary, suggestedCauseDetails, suggestedAction, causeCategories: CAUSE_CATEGORIES };
}

// ---------------------------------------------------------------------------
// Attendance adjustment after intervention
//
// When a student complies with absences by submitting activities, or an
// intervention otherwise works, staff can convert a student's absences/lates
// into "present" while keeping a special remark (e.g. "Passed after
// intervention"). Converting reduces the absent/late totals because those
// totals are derived from the attendance records.
// ---------------------------------------------------------------------------

async function studentAttendanceTotals(studentId, user) {
  const model = await buildRiskModel({ user });
  const r = model.byStudent.get(Number(studentId));
  const raw = r?.raw || {};
  return {
    absent: Number(raw.absent || 0),
    late: Number(raw.late || 0),
    attended: Number(raw.attended || 0),
    excused: Number(raw.excused || 0),
    total: Number(raw.total || 0),
    streak: Number(raw.streak || 0),
    lateStreak: Number(raw.lateStreak || 0),
  };
}

// Scan a student's events and return each occurrence currently counted as
// 'absent' or 'late'. Includes unmarked absences (no attendance row once the
// event's cutoff has passed). Non-attending student statuses (Deceased/
// Dropped/LOA) auto-excuse and produce no issues.
async function scanStudentAttendanceIssues(studentId, user) {
  studentId = Number(studentId);
  const student = await getScopedStudentBasic(studentId, user);
  if (!student) return null;
  const events = await all(
    `SELECT id, name, event_date AS eventDate, start_time AS startTime, end_time AS endTime,
            status, archived, series_id AS seriesId
     FROM events ORDER BY event_date ASC, id ASC`
  );
  const issues = [];
  if (!events.length) return { student, issues };
  const ids = events.map((e) => e.id);
  const placeholders = ids.map(() => '?').join(',');
  const records = await all(
    `SELECT a.id AS id, a.event_id AS eventId, a.status, a.method,
            a.checked_in_at AS checkedInAt, a.note, a.remark
     FROM attendance a
     WHERE a.student_id = ? AND a.event_id IN (${placeholders})`,
    [studentId, ...ids]
  );
  const recByEvent = new Map(records.map((r) => [Number(r.eventId), r]));
  const excluded = await exclusionsByEvent(ids);
  const now = new Date();
  const studentExcuse = studentStatusExcuseReason(student.status);
  if (!studentExcuse) {
    for (const e of events) {
      const ex = excluded.get(Number(e.id));
      if (ex && ex.has(Number(studentId))) continue;
      const rec = recByEvent.get(Number(e.id));
      let cls;
      if (rec) cls = displayStatus(e, rec);
      else {
        const cutoff = absentCutoff(e);
        cls = cutoff && now > cutoff ? 'absent' : null;
      }
      if (cls !== 'absent' && cls !== 'late') continue;
      issues.push({
        eventId: Number(e.id),
        eventName: e.name,
        eventDate: e.eventDate,
        startTime: e.startTime,
        endTime: e.endTime,
        eventStatus: e.status,
        eventArchived: Number(e.archived) ? 1 : 0,
        kind: cls,
        attendanceId: rec?.id != null ? Number(rec.id) : null,
        hasRecord: !!rec,
        originalStatus: rec?.status ?? null,
        originalClassification: cls,
        note: rec?.note ?? null,
        remark: rec?.remark ?? null,
        recordedAt: rec?.checkedInAt ?? null,
      });
    }
  }
  return { student, issues };
}

// List a student's current absence/lates occurrences plus totals, for an
// admin to pick which ones to convert to present after an intervention.
export async function listStudentAttendanceIssues(studentId, { user = null } = {}) {
  const scan = await scanStudentAttendanceIssues(studentId, user);
  if (!scan) return null;
  const totals = await studentAttendanceTotals(studentId, user);
  return {
    student: scan.student,
    issues: scan.issues,
    totals,
    adjustableKinds: ADJUSTABLE_ISSUE_KINDS,
    defaultRemark: DEFAULT_INTERVENTION_REMARK,
    remarkSuggestions: INTERVENTION_REMARK_SUGGESTIONS,
  };
}

function normalizeRemark(value) {
  if (value === undefined) return DEFAULT_INTERVENTION_REMARK;
  if (value === null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, 200) : null;
}

// Convert selected absence/lates occurrences to "present", stamping a special
// remark (default "Passed after intervention"). Records with no attendance row
// are created; existing rows keep their note unless a new note is supplied.
// Closed-event summaries are refreshed and the change is audit-logged.
export async function adjustStudentAttendance({
  studentId,
  eventIds = null,
  kinds = ADJUSTABLE_ISSUE_KINDS,
  remark = DEFAULT_INTERVENTION_REMARK,
  note = null,
  all = false,
  user = null,
} = {}) {
  const scan = await scanStudentAttendanceIssues(studentId, user);
  if (!scan) return { error: 'Student not found', status: 404 };
  const { student, issues } = scan;

  const kindFilter = new Set(
    (Array.isArray(kinds) && kinds.length ? kinds : ADJUSTABLE_ISSUE_KINDS)
      .map((k) => String(k).trim().toLowerCase())
      .filter((k) => ADJUSTABLE_ISSUE_KINDS.includes(k))
  );
  const requestedIds = Array.isArray(eventIds)
    ? new Set(eventIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
    : null;

  const remarkText = normalizeRemark(remark);
  const noteProvided = note !== undefined && note !== null;
  const noteText = noteProvided ? String(note).trim().slice(0, 1000) : null;

  const totalsBefore = await studentAttendanceTotals(studentId, user);

  const eligible = issues.filter((i) => kindFilter.has(i.kind));
  let targets;
  let skipped = [];
  if (requestedIds && requestedIds.size) {
    const eligibleIds = new Set(eligible.map((i) => i.eventId));
    targets = eligible.filter((i) => requestedIds.has(i.eventId));
    for (const id of requestedIds) {
      if (!eligibleIds.has(id)) skipped.push({ eventId: id, reason: 'Not a current absence/lates occurrence for this student' });
    }
  } else if (all) {
    targets = eligible;
  } else {
    return { error: 'Provide eventIds of absence/lates occurrences to convert, or set all=true', status: 400 };
  }

  const markedBy = user?.id || null;
  const converted = [];
  const affectedClosedEvents = new Set();

  for (const issue of targets) {
    const beforeClassification = issue.originalClassification;
    const beforeStatus = issue.originalStatus;
    if (issue.attendanceId) {
      // Re-read the current note so we can preserve it unless explicitly replaced.
      const current = await get('SELECT note FROM attendance WHERE id = ?', [issue.attendanceId]);
      const nextNote = noteProvided ? noteText || null : (current?.note ?? issue.note ?? null);
      await run(
        `UPDATE attendance SET status = 'present', method = 'manual', remark = ?, note = ?, marked_by = ? WHERE id = ?`,
        [remarkText, nextNote, markedBy, issue.attendanceId]
      );
      converted.push({
        eventId: issue.eventId,
        eventName: issue.eventName,
        eventDate: issue.eventDate,
        kind: issue.kind,
        attendanceId: issue.attendanceId,
        created: false,
        before: { classification: beforeClassification, status: beforeStatus },
        after: { classification: 'present', status: 'present' },
        remark: remarkText,
      });
    } else {
      const info = await run(
        `INSERT INTO attendance (event_id, student_id, status, method, note, checked_in_at, marked_by, remark)
         VALUES (?, ?, 'present', 'manual', ?, NULL, ?, ?)`,
        [issue.eventId, Number(studentId), noteProvided ? noteText || null : null, markedBy, remarkText]
      );
      converted.push({
        eventId: issue.eventId,
        eventName: issue.eventName,
        eventDate: issue.eventDate,
        kind: issue.kind,
        attendanceId: Number(info.lastInsertRowid),
        created: true,
        before: { classification: beforeClassification, status: null },
        after: { classification: 'present', status: 'present' },
        remark: remarkText,
      });
    }
    if (issue.eventStatus === 'closed') affectedClosedEvents.add(issue.eventId);
  }

  // Keep frozen closed-event report summaries accurate.
  for (const eventId of affectedClosedEvents) {
    try { await refreshClosedSummary(eventId); } catch { /* best-effort */ }
  }

  const totalsAfter = await studentAttendanceTotals(studentId, user);

  // Document the attendance adjustment as an intervention proof record so it
  // appears in intervention history and the interventions-only summary report.
  let adjustmentInterventionId = null;
  if (converted.length) {
    const proofBits = [];
    if (noteProvided && noteText) proofBits.push(`Proof: ${noteText}`);
    if (remarkText) proofBits.push(`Remark: ${remarkText}`);
    const actionTaken = `Converted ${converted.length} absence/lates occurrence(s) to present after intervention`
      + (proofBits.length ? ` · ${proofBits.join(' · ')}` : '');
    const flaggedTriggers = `absent ${totalsBefore.absent}→${totalsAfter.absent}; late ${totalsBefore.late}→${totalsAfter.late}`;
    const interventionDate = new Date().toISOString().slice(0, 10);
    const recordedBy = user?.name || user?.username || 'Staff';
    const summary = `${studentName(student)}: ${actionTaken}. Attendance snapshot: `
      + `absent ${totalsBefore.absent}→${totalsAfter.absent}, late ${totalsBefore.late}→${totalsAfter.late}. `
      + `Recorded by: ${recordedBy}.`;
    const info = await run(
      `INSERT INTO student_interventions (student_id, intervention_date, flagged_triggers, cause_category, cause_details, action_taken, summary, status, created_by, created_by_name, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, 'passed_after_intervention')`,
      [student.id, interventionDate, flaggedTriggers, null, noteProvided && noteText ? noteText : null, actionTaken, summary, user?.id || null, recordedBy]
    );
    adjustmentInterventionId = Number(info.lastInsertRowid);
  }

  await logAudit({
    user,
    action: 'intervention.adjust_attendance',
    entity: 'student',
    entityId: String(student.id),
    detail: `${studentName(student)} · converted ${converted.length} absence/lates → present${remarkText ? ` · remark: ${remarkText}` : ''}`
      + ` · absent ${totalsBefore.absent}→${totalsAfter.absent} · late ${totalsBefore.late}→${totalsAfter.late}`,
  });

  return {
    student,
    appliedStatus: 'present',
    remark: remarkText,
    note: noteProvided ? noteText || null : undefined,
    requested: requestedIds ? [...requestedIds] : (all ? eligible.map((i) => i.eventId) : []),
    converted,
    skipped,
    convertedCount: converted.length,
    totalsBefore,
    totalsAfter,
    adjustmentInterventionId,
  };
}
// ---------------------------------------------------------------------------
// Interventions-only summary report
//
// A single, self-contained listing of recorded interventions (no attendance
// risk noise) that staff can generate, download as PDF, and send for review.
// ---------------------------------------------------------------------------

export async function buildInterventionsReport({
  user = null,
  from = '',
  to = '',
  studentId = null,
  createdBy = null,
  causeCategory = '',
  search = '',
  programId = null,
  source = '',
  outcome = '',
  reviewStatus = '',
  dueFollowUp = false,
} = {}) {
  const scope = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
  const where = [];
  const args = [];

  const fromDate = String(from || '').trim().slice(0, 10);
  const toDate = String(to || '').trim().slice(0, 10);
  if (fromDate) { where.push('i.intervention_date >= ?'); args.push(fromDate); }
  if (toDate) { where.push('i.intervention_date <= ?'); args.push(toDate); }
  if (studentId && Number.isInteger(Number(studentId)) && Number(studentId) > 0) { where.push('i.student_id = ?'); args.push(Number(studentId)); }
  if (createdBy && Number.isInteger(Number(createdBy)) && Number(createdBy) > 0) { where.push('i.created_by = ?'); args.push(Number(createdBy)); }
  const cat = String(causeCategory || '').trim();
  if (cat) { where.push('i.cause_category = ?'); args.push(cat); }
  const q = String(search || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    where.push(`(LOWER(s.student_no) LIKE ? OR LOWER(s.first_name) LIKE ? OR LOWER(s.last_name) LIKE ?
      OR LOWER(COALESCE(i.action_taken, '')) LIKE ? OR LOWER(COALESCE(i.cause_details, '')) LIKE ?
      OR LOWER(COALESCE(i.cause_category, '')) LIKE ? OR LOWER(COALESCE(i.summary, '')) LIKE ?
      OR LOWER(COALESCE(i.created_by_name, '')) LIKE ?)`);
    args.push(like, like, like, like, like, like, like, like);
  }
  if (programId && Number.isInteger(Number(programId)) && Number(programId) > 0) { where.push('s.program_id = ?'); args.push(Number(programId)); }
  const outcomeFilter = String(outcome || '').trim();
  if (outcomeFilter) { where.push("COALESCE(i.outcome, 'pending') = ?"); args.push(outcomeFilter); }
  const reviewFilter = String(reviewStatus || '').trim();
  if (reviewFilter) { where.push("COALESCE(i.review_status, 'not_requested') = ?"); args.push(reviewFilter); }
  if (dueFollowUp) {
    const today = todayInTz();
    where.push('i.follow_up_done = 0 AND i.follow_up_date IS NOT NULL AND i.follow_up_date <= ?');
    args.push(today);
  }

  // "attendance-adjustment" source filter: only adjustment-generated records.
  const ADJUSTMENT_MARK = 'to present after intervention';
  if (String(source || '').trim() === 'attendance-adjustment') {
    where.push('i.action_taken LIKE ?');
    args.push(`%${ADJUSTMENT_MARK}%`);
  } else if (String(source || '').trim() === 'recorded') {
    where.push('(i.action_taken NOT LIKE ? OR i.action_taken IS NULL)');
    args.push(`%${ADJUSTMENT_MARK}%`);
  }

  const scopeWhere = `${where.length ? `WHERE ${where.join(' AND ')}` : 'WHERE 1=1'} ${scope.where}`;

  const interventions = (await all(
    `SELECT i.id, i.student_id AS studentId, i.intervention_date AS interventionDate,
            i.flagged_triggers AS flaggedTriggers, i.cause_category AS causeCategory, i.cause_details AS causeDetails,
            i.action_taken AS actionTaken, i.summary, i.status,
            i.created_by AS createdBy, i.created_by_name AS createdByName, i.created_at AS createdAt, i.updated_at AS updatedAt,
            COALESCE(i.outcome, 'pending') AS outcome, i.follow_up_date AS followUpDate,
            COALESCE(i.follow_up_done, 0) AS followUpDone, i.follow_up_notes AS followUpNotes,
            COALESCE(i.review_status, 'not_requested') AS reviewStatus, i.reviewed_by AS reviewedBy,
            i.reviewed_at AS reviewedAt, i.reviewer_comments AS reviewerComments,
            ru.name AS reviewedByName,
            s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName,
            s.course, s.year_level AS yearLevel, s.section, s.status AS studentStatus,
            s.program_id AS programId, s.department_id AS departmentId
     FROM student_interventions i
     JOIN students s ON s.id = i.student_id
     LEFT JOIN users ru ON ru.id = i.reviewed_by
     ${scope.join}
     ${scopeWhere}
     ORDER BY i.intervention_date DESC, i.created_at DESC, i.id DESC`,
    [...args, ...scope.params]
  )).map((r) => ({
    ...r,
    followUpDone: Number(r.followUpDone) ? 1 : 0,
    name: studentName(r),
    source: String(r.actionTaken || '').includes(ADJUSTMENT_MARK) ? 'attendance-adjustment' : 'recorded',
  }));

  // Summary aggregates (interventions only).
  const distinctStudents = new Set(interventions.map((i) => i.studentId)).size;
  const distinctStaff = new Set(interventions.map((i) => (i.createdByName || '').trim()).filter(Boolean)).size;
  const byCauseCategory = {};
  const byStatus = {};
  const bySource = { recorded: 0, 'attendance-adjustment': 0 };
  const byOutcome = {};
  const byReviewStatus = {};
  let followUpDue = 0;
  let followUpPending = 0;
  const todayStr = todayInTz();
  for (const i of interventions) {
    const catKey = i.causeCategory || 'Unspecified';
    byCauseCategory[catKey] = (byCauseCategory[catKey] || 0) + 1;
    const st = i.status || 'recorded';
    byStatus[st] = (byStatus[st] || 0) + 1;
    bySource[i.source] = (bySource[i.source] || 0) + 1;
    const oc = i.outcome || 'pending';
    byOutcome[oc] = (byOutcome[oc] || 0) + 1;
    const rs = i.reviewStatus || 'not_requested';
    byReviewStatus[rs] = (byReviewStatus[rs] || 0) + 1;
    if (!i.followUpDone && i.followUpDate) {
      followUpPending += 1;
      if (i.followUpDate <= todayStr) followUpDue += 1;
    }
  }
  const dates = interventions.map((i) => i.interventionDate).filter(Boolean).sort();

  return {
    generatedAt: new Date().toISOString(),
    filters: { from: fromDate || null, to: toDate || null, studentId: studentId || null, createdBy: createdBy || null, causeCategory: cat || null, search: q || null, programId: programId || null, source: source || null, outcome: outcomeFilter || null, reviewStatus: reviewFilter || null, dueFollowUp: !!dueFollowUp },
    summary: {
      totalInterventions: interventions.length,
      distinctStudents,
      distinctStaff,
      dateFrom: dates[0] || null,
      dateTo: dates[dates.length - 1] || null,
      byCauseCategory,
      byStatus,
      bySource,
      byOutcome,
      byReviewStatus,
      followUpDue,
      followUpPending,
    },
    interventions,
    causeCategories: CAUSE_CATEGORIES,
    outcomes: INTERVENTION_OUTCOMES,
    outcomeLabels: OUTCOME_LABELS,
    reviewStatuses: REVIEW_STATUSES,
    reviewStatusLabels: REVIEW_STATUS_LABELS,
  };
}

// ---------------------------------------------------------------------------
// Intervention outcome + follow-up + supervisor review
// ---------------------------------------------------------------------------

async function getScopedIntervention(interventionId, user) {
  const id = Number(interventionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const intervention = await get('SELECT * FROM student_interventions WHERE id = ?', [id]);
  if (!intervention) return null;
  const student = await getScopedStudentBasic(intervention.student_id, user);
  if (!student) return null;
  return { intervention, student };
}

async function reloadIntervention(id) {
  return get(
    `SELECT id, student_id AS studentId, intervention_date AS interventionDate, flagged_triggers AS flaggedTriggers,
            cause_category AS causeCategory, cause_details AS causeDetails, action_taken AS actionTaken,
            summary, status, created_by AS createdBy, created_by_name AS createdByName, created_at AS createdAt, updated_at AS updatedAt,
            outcome, follow_up_date AS followUpDate, COALESCE(follow_up_done, 0) AS followUpDone, follow_up_notes AS followUpNotes,
            COALESCE(review_status, 'not_requested') AS reviewStatus, reviewed_by AS reviewedBy, reviewed_at AS reviewedAt, reviewer_comments AS reviewerComments,
            (SELECT u.name FROM users u WHERE u.id = student_interventions.reviewed_by) AS reviewedByName
     FROM student_interventions WHERE id = ?`,
    [id]
  );
}

// Convert a scan of currently absent/lates occurrences into per-intervention recurrence.
async function recurrenceForStudent(studentId, user) {
  try {
    const scan = await scanStudentAttendanceIssues(studentId, user);
    return scan?.issues || [];
  } catch {
    return [];
  }
}

export async function listStudentInterventionsWithOutcome(studentId, { user = null } = {}) {
  return listInterventions(studentId, { user });
}

export async function updateInterventionOutcome(interventionId, { outcome, followUpDate, followUpDone, followUpNotes } = {}, user = null) {
  const scoped = await getScopedIntervention(interventionId, user);
  if (!scoped) return { error: 'Intervention not found', status: 404 };
  const { intervention, student } = scoped;

  let nextOutcome = String(outcome || '').trim();
  if (!nextOutcome) nextOutcome = intervention.outcome || 'pending';
  if (!INTERVENTION_OUTCOMES.includes(nextOutcome)) {
    return { error: `Outcome must be one of: ${INTERVENTION_OUTCOMES.join(', ')}`, status: 400 };
  }
  const nextFollowUpDate = followUpDate === undefined ? (intervention.follow_up_date || null) : normalizeDateOrNull(followUpDate);
  if (followUpDate && !nextFollowUpDate) return { error: 'Follow-up date must be a valid YYYY-MM-DD date', status: 400 };
  const nextDone = followUpDone === undefined ? (Number(intervention.follow_up_done) ? 1 : 0) : (followUpDone ? 1 : 0);
  const nextNotes = followUpNotes === undefined ? (intervention.follow_up_notes || null) : (String(followUpNotes || '').trim() || null);

  await run(
    `UPDATE student_interventions
        SET outcome = ?, follow_up_date = ?, follow_up_done = ?, follow_up_notes = ?, updated_at = datetime('now')
      WHERE id = ?`,
    [nextOutcome, nextFollowUpDate, nextDone, nextNotes, intervention.id]
  );

  await logAudit({
    user,
    action: 'intervention.outcome',
    entity: 'student',
    entityId: String(intervention.student_id),
    detail: `${studentName(student)} · intervention ${intervention.id} · outcome ${intervention.outcome || 'pending'}→${nextOutcome}`
      + `${nextFollowUpDate ? ` · follow-up ${nextFollowUpDate}` : ''}${nextDone ? ' · follow-up done' : ''}`,
  });
  return { intervention: await reloadIntervention(intervention.id) };
}

export async function requestInterventionReview(interventionId, user = null) {
  const scoped = await getScopedIntervention(interventionId, user);
  if (!scoped) return { error: 'Intervention not found', status: 404 };
  const { intervention, student } = scoped;
  if (intervention.review_status === 'pending') return { intervention: await reloadIntervention(intervention.id) };
  await run(
    `UPDATE student_interventions
        SET review_status = 'pending', reviewed_by = NULL, reviewed_at = NULL, updated_at = datetime('now')
      WHERE id = ?`,
    [intervention.id]
  );
  await logAudit({
    user,
    action: 'intervention.review_requested',
    entity: 'student',
    entityId: String(intervention.student_id),
    detail: `${studentName(student)} · intervention ${intervention.id} · sent for review`,
  });
  return { intervention: await reloadIntervention(intervention.id) };
}

export async function reviewIntervention(interventionId, { reviewStatus, reviewerComments } = {}, user = null) {
  const scoped = await getScopedIntervention(interventionId, user);
  if (!scoped) return { error: 'Intervention not found', status: 404 };
  const { intervention, student } = scoped;
  const decision = String(reviewStatus || '').trim();
  if (!['approved', 'changes_requested'].includes(decision)) {
    return { error: 'Review status must be approved or changes_requested', status: 400 };
  }
  const comments = String(reviewerComments || '').trim() || null;
  if (decision === 'changes_requested' && !comments) return { error: 'Reviewer comments are required when requesting changes', status: 400 };

  await run(
    `UPDATE student_interventions
        SET review_status = ?, reviewed_by = ?, reviewed_at = datetime('now'), reviewer_comments = ?, updated_at = datetime('now')
      WHERE id = ?`,
    [decision, user?.id || null, comments, intervention.id]
  );
  await logAudit({
    user,
    action: 'intervention.review',
    entity: 'student',
    entityId: String(intervention.student_id),
    detail: `${studentName(student)} · intervention ${intervention.id} · ${decision}${comments ? ` · ${comments}` : ''}`,
  });
  return { intervention: await reloadIntervention(intervention.id) };
}

export async function listDueFollowUps({ user = null, limit = 50, includeRecurred = false } = {}) {
  const scope = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
  const today = todayInTz();
  const lim = Math.min(500, Math.max(1, Number(limit) || 50));

  const dueRows = await all(
    `SELECT i.id, i.student_id AS studentId, i.intervention_date AS interventionDate, i.outcome,
            i.follow_up_date AS followUpDate, i.action_taken AS actionTaken, i.cause_category AS causeCategory,
            i.created_by_name AS createdByName,
            s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName, s.course,
            s.program_id AS programId, s.department_id AS departmentId
     FROM student_interventions i
     JOIN students s ON s.id = i.student_id
     ${scope.join}
     WHERE i.follow_up_done = 0 AND i.follow_up_date IS NOT NULL AND i.follow_up_date <= ? ${scope.where}
     ORDER BY i.follow_up_date ASC, i.id ASC
     LIMIT ?`,
    [today, ...scope.params, lim]
  );

  const items = dueRows.map((r) => ({
    ...r,
    name: studentName(r),
    kind: 'follow_up_due',
    reason: `Follow-up due ${r.followUpDate}`,
  }));

  if (includeRecurred) {
    // Recurred: previously passed/converted students with NEW absences/lates after the intervention date.
    const scope2 = studentScopeFilter(user, { studentAlias: 's', programAlias: 'p_scope' });
    const candidates = await all(
      `SELECT i.id, i.student_id AS studentId, i.intervention_date AS interventionDate, i.outcome,
              i.action_taken AS actionTaken, i.cause_category AS causeCategory, i.created_by_name AS createdByName,
              s.student_no AS studentNo, s.first_name AS firstName, s.last_name AS lastName, s.course,
              s.program_id AS programId, s.department_id AS departmentId
       FROM student_interventions i
       JOIN students s ON s.id = i.student_id
       ${scope2.join}
       WHERE i.outcome = 'passed_after_intervention' ${scope2.where}
       ORDER BY i.intervention_date DESC, i.id DESC
       LIMIT 200`,
      scope2.params
    );
    for (const c of candidates) {
      if (items.some((x) => x.id === c.id)) continue;
      const scan = await scanStudentAttendanceIssues(c.studentId, user);
      const recurred = (scan?.issues || []).filter((i) => String(i.eventDate || '') > String(c.interventionDate || ''));
      if (recurred.length) {
        // Auto-set outcome to not_worked when new absences/lates recurred after a passed intervention.
        try {
          const info = await run(
            `UPDATE student_interventions SET outcome = 'not_worked', updated_at = datetime('now') WHERE id = ? AND outcome = 'passed_after_intervention'`,
            [c.id]
          );
          if (info.changes) {
            await logAudit({
              user,
              action: 'intervention.recurred',
              entity: 'student',
              entityId: String(c.studentId),
              detail: `${studentName(c)} · intervention ${c.id} auto-marked not_worked · ${recurred.length} new absence/lates`,
            });
          }
        } catch { /* best-effort */ }
        items.push({
          ...c,
          name: studentName(c),
          kind: 'recurred',
          recurredCount: recurred.length,
          recurred: recurred.slice(0, 5),
          reason: `${recurred.length} new absence/lates after intervention`,
          outcome: 'not_worked',
        });
      }
    }
  }
  return { today, items };
}
