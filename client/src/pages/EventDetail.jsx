import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { QRCodeCanvas } from 'qrcode.react';
import { api, exportCsv } from '../api.js';
import { phaseOf, EVENT_PHASES } from '../eventStatus.js';
import Modal from '../components/Modal.jsx';
import Spinner from '../components/Spinner.jsx';

const STATUSES = ['present', 'late', 'excused', 'absent'];
const statusClass = {
  early: 'pill-cyan',
  'on-time': 'pill-green',
  present: 'pill-blue',
  late: 'pill-amber',
  excused: 'pill-purple',
  absent: 'pill-red',
};
const statusLabel = {
  early: 'Early',
  'on-time': 'On-time',
  present: 'Present',
  late: 'Late',
  excused: 'Excused',
  absent: 'Absent',
};
const statusShort = {
  early: 'E',
  'on-time': 'O',
  present: 'P',
  late: 'L',
  excused: 'X',
  absent: 'A',
};
const ATTENDED = ['early', 'on-time', 'present', 'late'];
const ALL_STATUSES = ['early', 'on-time', 'present', 'late', 'excused', 'absent'];

function fmtTime(sqliteUtc) {
  if (!sqliteUtc) return '—';
  try {
    return new Date(String(sqliteUtc).replace(' ', 'T') + 'Z').toLocaleTimeString();
  } catch {
    return '—';
  }
}

function duration(inAt, outAt) {
  if (!inAt || !outAt) return '—';
  try {
    const ms = new Date(String(outAt).replace(' ', 'T') + 'Z') - new Date(String(inAt).replace(' ', 'T') + 'Z');
    if (ms < 0) return '—';
    const mins = Math.floor(ms / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h ? `${h}h ${m}m` : `${m}m`;
  } catch {
    return '—';
  }
}

export default function EventDetail() {
  const { id } = useParams();
  const [event, setEvent] = useState(null);
  const [attendance, setAttendance] = useState([]);
  const [students, setStudents] = useState([]);
  const [attendees, setAttendees] = useState(null);
  const [tab, setTab] = useState('list');
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [showQr, setShowQr] = useState(false);
  const [search, setSearch] = useState('');
  const [attendeeSearch, setAttendeeSearch] = useState('');
  const [attendeeSection, setAttendeeSection] = useState('');
  const [attendeeSel, setAttendeeSel] = useState(() => new Set());
  const [markSel, setMarkSel] = useState(() => new Set());
  const [bulkMarkBusy, setBulkMarkBusy] = useState(false);
  const [bulkExcuseOpen, setBulkExcuseOpen] = useState(false);
  const [bulkExcuseReason, setBulkExcuseReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [excuseFor, setExcuseFor] = useState(null);
  const [excuseReason, setExcuseReason] = useState('');
  const [seriesData, setSeriesData] = useState(null);
  const [showContinue, setShowContinue] = useState(false);
  const [continueForm, setContinueForm] = useState({ eventDate: '', startTime: '', endTime: '', name: '' });
  const [blocs, setBlocs] = useState([]);
  const [selectedBlocIds, setSelectedBlocIds] = useState([]);
  const [pdfModal, setPdfModal] = useState(null); // export options state
  const [pdfBusy, setPdfBusy] = useState(false);

  async function load() {
    try {
      const [ev, att, studs, list, blocList] = await Promise.all([
        api.getEvent(id),
        api.getEventAttendance(id),
        api.getStudents(),
        api.getEventAttendees(id),
        api.getBlocs().catch(() => []),
      ]);
      setEvent(ev);
      setAttendance(att);
      setStudents(studs);
      setAttendees(list);
      setBlocs(Array.isArray(blocList) ? blocList : []);
      setAttendeeSel(new Set());
      if (ev.seriesId) {
        api.getSeries(ev.seriesId).then(setSeriesData).catch(() => {});
      } else {
        setSeriesData(null);
      }
    } catch (e) {
      setError(e.message);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => { setMarkSel(new Set()); }, [id, search, tab]);

  const attendedByStudent = useMemo(() => {
    const m = {};
    for (const a of attendance) m[a.studentId] = a;
    return m;
  }, [attendance]);

  async function applyStatus(student, status, note = '') {
    try {
      const existing = attendedByStudent[student.id];
      const payloadNote = status === 'excused' ? note : '';
      if (existing && existing.id) {
        if (status === 'none') {
          await api.deleteAttendance(existing.id);
        } else {
          await api.updateAttendance(existing.id, { status, note: payloadNote });
        }
      } else if (status !== 'none') {
        await api.manualAttendance({ eventId: Number(id), studentId: student.id, status, note: payloadNote });
      }
      await load();
      flash(`${student.firstName} ${student.lastName} · ${status === 'none' ? 'cleared' : status}`);
    } catch (e) {
      alert(e.message);
    }
  }

  function setStatus(student, status) {
    if (status === 'excused') {
      setExcuseReason('');
      setExcuseFor(student);
      return;
    }
    applyStatus(student, status);
  }

  function confirmExcuse() {
    const reason = excuseReason.trim();
    if (!reason) return;
    const student = excuseFor;
    setExcuseFor(null);
    applyStatus(student, 'excused', reason);
  }

  function flash(msg) {
    setToast(msg);
    setTimeout(() => setToast(''), 1800);
  }

  function toggleMarkSel(studentId) {
    setMarkSel((prev) => {
      const next = new Set(prev);
      if (next.has(studentId)) next.delete(studentId); else next.add(studentId);
      return next;
    });
  }

  async function runBulkMark(action, payload = {}) {
    setBulkMarkBusy(true);
    try {
      const res = await api.bulkAttendance({ eventId: Number(id), action, ...payload });
      await load();
      flash(`Bulk attendance: ${res.updated || 0} updated${res.skipped ? `, ${res.skipped} skipped` : ''}`);
      if (action !== 'mark-remaining-absent') setMarkSel(new Set());
      return res;
    } catch (e) {
      alert(e.message);
      return null;
    } finally {
      setBulkMarkBusy(false);
    }
  }

  async function markRemainingAbsent() {
    if (event?.status !== 'active') return;
    if (!confirm('Mark all remaining on-list students as absent for this active event?\n\nStudents who already have an attended/excused record will be kept. Deceased/Dropped/LOA students remain auto-excused.')) return;
    await runBulkMark('mark-remaining-absent', { status: 'absent' });
  }

  async function confirmBulkExcuse() {
    const reason = bulkExcuseReason.trim();
    const ids = [...markSel];
    if (!reason || !ids.length) return;
    setBulkExcuseOpen(false);
    setBulkExcuseReason('');
    await runBulkMark('excuse-selected', { studentIds: ids, status: 'excused', note: reason });
  }

  async function exportPdf() {
    // open flexible export modal (defaults to attending list)
    const sections = [...new Set(attendance.map((r) => String(r.section || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const courses = [...new Set(attendance.map((r) => String(r.course || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const years = [...new Set(attendance.map((r) => String(r.yearLevel || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    setPdfModal({
      roster: 'attending', // attending | all | not-attending | selected
      section: '',
      course: '',
      yearLevel: '',
      blocId: '',
      statuses: new Set(), // classification/status filters
      includePending: false,
      includeNotAttending: false,
      sections,
      courses,
      years,
    });
  }

  async function runEventPdfExport() {
    if (!pdfModal) return;
    setPdfBusy(true);
    try {
      let rows = Array.isArray(attendance) ? [...attendance] : [];
      const labels = [];

      // bloc filter (fetch members)
      if (pdfModal.blocId) {
        const bloc = blocs.find((b) => String(b.id) === String(pdfModal.blocId));
        const membersRes = await api.getBlocMembers(pdfModal.blocId);
        const memberIds = new Set((membersRes?.members || []).map((m) => Number(m.studentId)));
        rows = rows.filter((r) => memberIds.has(Number(r.studentId)));
        labels.push(`Bloc: ${bloc?.name || pdfModal.blocId}`);
      }

      if (pdfModal.roster === 'attending') {
        rows = rows.filter((r) => r.attending !== false);
        labels.push('Attending/on-list only');
      } else if (pdfModal.roster === 'not-attending') {
        rows = rows.filter((r) => r.attending === false);
        labels.push('Not attending/off-list only');
      } else if (pdfModal.roster === 'selected') {
        const sel = attendeeSel instanceof Set ? attendeeSel : new Set();
        rows = rows.filter((r) => sel.has(Number(r.studentId)));
        labels.push(`Selected attendees (${sel.size})`);
      } else {
        labels.push('All scoped students');
      }

      if (pdfModal.section) {
        rows = rows.filter((r) => String(r.section || '').trim() === pdfModal.section);
        labels.push(`Section: ${pdfModal.section}`);
      }
      if (pdfModal.course) {
        rows = rows.filter((r) => String(r.course || '').trim() === pdfModal.course);
        labels.push(`Course/Program: ${pdfModal.course}`);
      }
      if (pdfModal.yearLevel) {
        rows = rows.filter((r) => String(r.yearLevel || '').trim() === pdfModal.yearLevel);
        labels.push(`Year level: ${pdfModal.yearLevel}`);
      }

      if (pdfModal.statuses && pdfModal.statuses.size) {
        const wanted = new Set([...pdfModal.statuses].map(String));
        rows = rows.filter((r) => {
          if (r.attending === false) return wanted.has('not-attending');
          const cls = r.classification || 'pending';
          return wanted.has(cls);
        });
        labels.push(`Status: ${[...wanted].join(', ')}`);
      } else {
        if (!pdfModal.includeNotAttending && pdfModal.roster === 'all') {
          rows = rows.filter((r) => r.attending !== false);
          labels.push('Excluded off-list rows');
        }
        if (!pdfModal.includePending) {
          rows = rows.filter((r) => r.attending === false || r.classification);
        } else if (pdfModal.roster !== 'not-attending') {
          labels.push('Includes pending');
        }
      }

      rows.sort((a, b) => {
        const la = String(a.lastName || '');
        const lb = String(b.lastName || '');
        const c = la.localeCompare(lb, undefined, { sensitivity: 'base' });
        if (c !== 0) return c;
        return String(a.firstName || '').localeCompare(String(b.firstName || ''), undefined, { sensitivity: 'base' });
      });

      const { exportEventPdf } = await import('../pdf.js');
      exportEventPdf(event, rows, null, {
        scopeLabel: labels.join(' · ') || 'Filtered attendance list',
        criteriaLabel: labels.join(' · ') || 'Filtered attendance list',
        fileSuffix: labels.slice(0, 2).join('-') || 'filtered',
        includeSection: true,
        includeYearLevel: true,
      });
      setPdfModal(null);
      flash(`Exported ${rows.length} student(s) to PDF`);
    } catch (e) {
      alert(e.message || 'Unable to export PDF');
    } finally {
      setPdfBusy(false);
    }
  }

  async function closeEvent() {
    if (!confirm(`Close "${event.name}" and consolidate attendance?\n\nEvery student without a check-in will be marked absent and the final report will be locked.`)) return;
    setBusy(true);
    try {
      const updated = await api.closeEvent(id);
      setEvent(updated);
      flash('Event closed · attendance consolidated');
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function reopenEvent() {
    if (!confirm('Reopen this event? Auto-generated absents will be cleared so students can check in again.')) return;
    setBusy(true);
    try {
      const updated = await api.reopenEvent(id);
      setEvent(updated);
      flash('Event reopened');
      await load();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function archiveEvent() {
    if (!confirm(`Archive "${event.name}"?\n\nIt moves to the Archived section of the Events page. Attendance and reports keep it.`)) return;
    setBusy(true);
    try {
      const updated = await api.archiveEvent(id);
      setEvent(updated);
      flash('Event archived');
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function unarchiveEvent() {
    setBusy(true);
    try {
      const updated = await api.unarchiveEvent(id);
      setEvent(updated);
      flash('Event unarchived · back in the main list');
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function addContinuation() {
    if (!continueForm.eventDate) {
      alert('Select a date for the continuation day');
      return;
    }
    setBusy(true);
    try {
      const created = await api.addContinuationDay(id, {
        eventDate: continueForm.eventDate,
        startTime: continueForm.startTime || event.startTime,
        endTime: continueForm.endTime || event.endTime,
        name: continueForm.name || event.seriesName || event.name,
      });
      setShowContinue(false);
      setContinueForm({ eventDate: '', startTime: '', endTime: '', name: '' });
      flash('Continuation day added');
      window.location.href = `/events/${created.id}`;
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  // Attendee list: removing students also deletes their check-in for this event.
  async function updateAttendees(studentIds, attending) {
    if (!studentIds.length) return;
    if (!attending) {
      const who = studentIds.length === 1 ? 'this student' : `these ${studentIds.length} students`;
      const ok = confirm(
        `Remove ${who} from "${event.name}"?\n\nAny check-in they have for this event is deleted, and the event stops counting for them in reports.`
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      const res = await api.setEventAttendees(id, { studentIds, attending });
      await load();
      flash(
        `${res.changed} ${res.changed === 1 ? 'student' : 'students'} ${attending ? 'added to' : 'removed from'} the event · ${res.attending}/${res.totalStudents} attending`
      );
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function restoreAllAttendees() {
    if (!confirm(`Put every student back on "${event.name}"?\n\nAll removals for this event are cleared.`)) return;
    setBusy(true);
    try {
      const res = await api.resetEventAttendees(id);
      await load();
      flash(res.changed ? `All students restored · ${res.attending}/${res.totalStudents} attending` : 'Everyone already attends this event');
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function applySelectedBlocs() {
    const blocIds = selectedBlocIds.map(Number).filter(Number.isFinite);
    if (!blocIds.length) return;
    setBusy(true);
    try {
      const res = await api.applyEventBlocs(id, blocIds);
      await load();
      setSelectedBlocIds([]);
      flash(`Applied ${blocIds.length} bloc(s): added ${res.added || 0} member(s) to attendee list`);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  // "Only selected attend": exactly the ticked students stay on the list.
  async function onlyTheseAttend() {
    const keep = [...attendeeSel];
    if (!keep.length) return;
    const others = rosterTotal - keep.length;
    const ok = confirm(
      `Only ${keep.length === 1 ? 'this student' : `these ${keep.length} students`} will attend "${event.name}"?\n\n` +
        `Everyone else (${Math.max(0, others)}) is removed — their check-ins for this event are deleted. ` +
        `Ticked students currently off the list are added back without their old check-in.`
    );
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api.setEventAttendeesOnly(id, keep);
      await load();
      flash(`Only selected kept · +${res.added} −${res.removed} · ${res.attending}/${res.totalStudents} attending`);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }

  function toggleAttendee(studentId) {
    setAttendeeSel((prev) => {
      const next = new Set(prev);
      if (next.has(studentId)) next.delete(studentId);
      else next.add(studentId);
      return next;
    });
  }

  function toggleAttendeeShown(rows) {
    setAttendeeSel((prev) => {
      const next = new Set(prev);
      const allShown = rows.length > 0 && rows.every((r) => prev.has(r.studentId));
      for (const r of rows) {
        if (allShown) next.delete(r.studentId);
        else next.add(r.studentId);
      }
      return next;
    });
  }

  if (error) return <div className="alert alert-error">{error}</div>;
  if (!event) return <div className="card"><Spinner label="Loading event…" size="lg" variant="panel" /></div>;

  const attendedCount = attendance.filter((a) => ATTENDED.includes(a.classification)).length;
  const rate = event.totalStudents ? Math.round((attendedCount / event.totalStudents) * 100) : 0;
  const phase = phaseOf(event);
  const phaseMeta = EVENT_PHASES[phase] || EVENT_PHASES.active;
  const filteredStudents = students.filter((s) => {
    const q = search.toLowerCase();
    return (
      !q ||
      s.firstName.toLowerCase().includes(q) ||
      s.lastName.toLowerCase().includes(q) ||
      s.studentNo.toLowerCase().includes(q)
    );
  });

  // Attendee list state: "attending" rows are everyone on the list; the rest are off it.
  const attendeeRows = attendees?.students || [];
  const rosterTotal = attendees ? attendees.totalStudents : event.totalStudents;
  const attendingCount = attendeeRows.filter((s) => s.attending).length;
  const excludedCount = attendees?.excludedCount || 0;
  const offListIds = new Set(attendeeRows.filter((s) => !s.attending).map((s) => s.studentId));
  const filteredAttendance = attendance.filter((a) => a.attending !== false);
  const sectionOptions = [...new Set(attendeeRows.map((s) => String(s.section || '').trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const sectionGroups = sectionOptions.map((sec) => {
    const rows = attendeeRows.filter((s) => String(s.section || '').trim() === sec);
    const ids = rows.map((s) => s.studentId);
    const onIds = ids.filter((sid) => !offListIds.has(sid));
    const offIds = ids.filter((sid) => offListIds.has(sid));
    return { section: sec, ids, onIds, offIds, total: ids.length };
  });
  const filteredAttendeeRows = attendeeRows.filter((s) => {
    const q = attendeeSearch.toLowerCase();
    const section = String(s.section || '').trim();
    return (
      (!attendeeSection || section === attendeeSection) &&
      (!q ||
        s.firstName.toLowerCase().includes(q) ||
        s.lastName.toLowerCase().includes(q) ||
        s.studentNo.toLowerCase().includes(q) ||
        section.toLowerCase().includes(q))
    );
  });
  const sectionIds = attendeeSection ? attendeeRows.filter((s) => String(s.section || '').trim() === attendeeSection).map((s) => s.studentId) : [];
  const sectionOffIds = sectionIds.filter((sid) => offListIds.has(sid));
  const sectionOnIds = sectionIds.filter((sid) => !offListIds.has(sid));

  function selectSectionIds(ids) {
    setAttendeeSel((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }

  async function onlySectionAttend(sec = attendeeSection) {
    const ids = sec === attendeeSection ? sectionIds : attendeeRows.filter((s) => String(s.section || '').trim() === sec).map((s) => s.studentId);
    if (!sec || ids.length === 0) return;
    setBusy(true);
    setError('');
    try {
      await api.setEventAttendeesOnly(Number(id), ids);
      setToast(`Only section ${sec} attends this event.`);
      setTimeout(() => setToast(''), 2500);
      await load();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  }
  const selOffList = [...attendeeSel].filter((sid) => offListIds.has(sid));
  const selOnList = [...attendeeSel].filter((sid) => !offListIds.has(sid));
  const allShownSelected =
    filteredAttendeeRows.length > 0 && filteredAttendeeRows.every((r) => attendeeSel.has(r.studentId));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <Link to="/events" className="link back">← Events</Link>
          <h2>
            {event.name}
            <span className={`pill ${phaseMeta.pill}`} style={{ marginLeft: '0.6rem', verticalAlign: 'middle' }}>
              {phaseMeta.label}
            </span>
            {Number(event.archived) ? (
              <span className="pill pill-gray" style={{ marginLeft: '0.4rem', verticalAlign: 'middle' }}>
                Archived
              </span>
            ) : null}
          </h2>
          <p className="muted">
            {event.eventDate}
            {event.startTime ? ` · ${event.startTime}${event.endTime ? `–${event.endTime}` : ''}` : ''}
            {event.location ? ` · ${event.location}` : ''}
          </p>
        </div>
        <div className="head-actions">
          {event.status === 'active' ? (
            <>
              <Link className="btn btn-primary" to={`/events/${id}/scan`}>Scan QR</Link>
              <button className="btn" onClick={() => setShowQr(true)}>Check-in QR</button>
              <button className="btn btn-danger" onClick={closeEvent} disabled={busy}>
                {busy ? 'Closing…' : 'Close Event'}
              </button>
            </>
          ) : (
            <>
              <button className="btn" onClick={reopenEvent} disabled={busy}>
                {busy ? 'Reopening…' : 'Reopen Event'}
              </button>
              {Number(event.archived) ? (
                <button className="btn" onClick={unarchiveEvent} disabled={busy} title="Move back into the main Events list">
                  Unarchive
                </button>
              ) : (
                <button className="btn" onClick={archiveEvent} disabled={busy} title="Move to the Archived section">
                  Archive
                </button>
              )}
            </>
          )}
          <button className="btn" onClick={() => exportCsv('event', id)}>Export CSV</button>
          <button className="btn" onClick={exportPdf}>Export PDF…</button>
          <button
            className="btn"
            title="Blank paper sign-in sheet for this event"
            onClick={() => window.open(`/events/${id}/print-sheet`, '_blank')}
          >
            Print Sheet
          </button>
          {event.status === 'active' && (
            <button className="btn" onClick={() => setShowContinue(true)}>
              Add Day (continuation)
            </button>
          )}
        </div>
      </div>

      {event.status !== 'active' ? (
        <div className="alert alert-info">
          This event is closed — check-in is turned off and attendance has been consolidated.
          {Number(event.archived)
            ? ' It is archived, so it lives in the Archived section of the Events page (it still counts in reports).'
            : ''}
        </div>
      ) : phase === 'upcoming' ? (
        <div className="alert alert-info">
          This event is coming soon — it starts{event.startTime ? ` at ${event.startTime}` : ''} on {event.eventDate}.
          Check-ins made before it starts are recorded as <strong>Early</strong>.
        </div>
      ) : null}

      {event.seriesId && seriesData && seriesData.days && seriesData.days.length > 1 && (
        <div className="card">
          <div className="card-head">
            <h3>Multi-day series · {event.seriesName || seriesData.name}</h3>
            <span className="muted small">{seriesData.days.length} days</span>
          </div>
          <div className="series-strip">
            {seriesData.days.map((d) => (
              <Link key={d.id} to={`/events/${d.id}`} className={`series-chip${Number(d.id) === Number(id) ? ' active' : ''}`}>
                <div className="series-chip-date">{d.eventDate}</div>
                <div className="series-chip-name">{d.startTime || ''}</div>
              </Link>
            ))}
          </div>
          <p className="muted small" style={{ margin: '0.4rem 0 0' }}>
            Reports count this series as one logical event. Attendee lists are copied to new continuation days.
          </p>
        </div>
      )}
      {event.reportSummary && (
        <div className="card consolidate-card">
          <div className="card-head">
            <h3>Consolidated Attendance</h3>
            <span className="muted small">
              Closed {event.closedAt ? new Date(String(event.closedAt).replace(' ', 'T') + 'Z').toLocaleString() : ''}
            </span>
          </div>
          <div className="consolidate-grid">
            <ConsolidateStat label="Attended" value={event.reportSummary.attended} />
            <ConsolidateStat label="Early" value={event.reportSummary.early} />
            <ConsolidateStat label="On-time" value={event.reportSummary.onTime} />
            <ConsolidateStat label="Late" value={event.reportSummary.late} />
            <ConsolidateStat label="Excused" value={event.reportSummary.excused} />
            <ConsolidateStat label="Absent" value={event.reportSummary.absent} />
            <ConsolidateStat label="Rate" value={`${event.reportSummary.rate}%`} />
          </div>
        </div>
      )}

      <div className="stat-grid">
        <div className="stat-card accent-blue">
          <div className="stat-value">{attendedCount}</div>
          <div className="stat-label">Checked in</div>
        </div>
        <div className="stat-card accent-purple">
          <div className="stat-value">{rosterTotal}</div>
          <div className="stat-label">Attendees</div>
        </div>
        <div className="stat-card accent-green">
          <div className="stat-value">{rate}%</div>
          <div className="stat-label">Attendance rate</div>
        </div>
        <div className="stat-card accent-amber">
          <div className="stat-value" style={{ textTransform: 'capitalize' }}>{event.status}</div>
          <div className="stat-label">Check-in status</div>
        </div>
      </div>

      <div className="tabs">
        <button className={tab === 'list' ? 'active' : ''} onClick={() => setTab('list')}>
          Attendance ({attendedCount}/{filteredAttendance.length})
        </button>
        <button className={tab === 'mark' ? 'active' : ''} onClick={() => setTab('mark')}>Mark Attendance</button>
        <button className={tab === 'attendees' ? 'active' : ''} onClick={() => setTab('attendees')}>
          Attendees ({attendingCount}/{rosterTotal})
        </button>
      </div>

      {tab === 'list' && (
        <div className="card table-card">
          <table className="table">
            <thead>
              <tr>
                <th>Student No</th>
                <th>Name</th>
                <th>Status</th>
                <th>Method</th>
                <th>Time In</th>
                <th>Time Out</th>
                <th>Duration</th>
                <th className="right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredAttendance.length === 0 && (
                <tr><td colSpan={8} className="muted center">No students on the attendee list yet.</td></tr>
              )}
              {filteredAttendance.map((a) => (
                <tr key={a.id ?? `s${a.studentId}`}>
                  <td className="mono">{a.studentNo}</td>
                  <td className="strong">{a.lastName}, {a.firstName}</td>
                  <td>
                    {a.classification ? (
                      <span className={`pill ${statusClass[a.classification] || 'pill-gray'}`}>
                        {statusLabel[a.classification] || a.classification}
                      </span>
                    ) : (
                      <span className="muted small">Pending</span>
                    )}
                    {a.classification === 'excused' && a.note && (
                      <div className="muted small" style={{ marginTop: '0.2rem' }}>{a.note}</div>
                    )}
                    {a.remark && (
                      <div className="muted small" style={{ marginTop: '0.2rem' }} title="Remark">{a.remark}</div>
                    )}
                  </td>
                  <td className="muted">{a.method || '—'}</td>
                  <td className="muted small">{fmtTime(a.checkedInAt)}</td>
                  <td className="muted small">
                    {a.checkedOutAt ? fmtTime(a.checkedOutAt) : a.checkedInAt ? <span className="pill pill-amber">On site</span> : '—'}
                  </td>
                  <td className="muted small">{duration(a.checkedInAt, a.checkedOutAt)}</td>
                  <td className="right">
                    {a.id ? (
                      <div className="seg seg-sm">
                        {ALL_STATUSES.map((st) => (
                          <button
                            key={st}
                            className={`seg-btn ${a.classification === st ? 'active' : ''}`}
                            onClick={() => setStatus({ id: a.studentId, firstName: a.firstName, lastName: a.lastName }, st)}
                            title={statusLabel[st] || st}
                          >
                            {statusShort[st] || st[0].toUpperCase()}
                          </button>
                        ))}
                        <button className="seg-btn" onClick={() => setStatus({ id: a.studentId }, 'none')} title="Clear">
                          ✕
                        </button>
                      </div>
                    ) : (
                      <span className="muted small">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'mark' && (
        <>
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
            <input
              className="search"
              placeholder="Search students…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="toolbar-actions" style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                className="btn btn-sm"
                disabled={bulkMarkBusy || filteredStudents.length === 0}
                onClick={() => {
                  const ids = filteredStudents.map((s) => s.id);
                  const allSelected = ids.length > 0 && ids.every((sid) => markSel.has(sid));
                  setMarkSel((prev) => {
                    const next = new Set(prev);
                    for (const sid of ids) { if (allSelected) next.delete(sid); else next.add(sid); }
                    return next;
                  });
                }}
              >
                {filteredStudents.length > 0 && filteredStudents.every((s) => markSel.has(s.id)) ? 'Unselect filtered' : 'Select filtered'}
              </button>
              <span className="muted small">{markSel.size} selected</span>
              {event.status === 'active' && (
                <>
                  {['present', 'late', 'absent'].map((st) => (
                    <button
                      key={st}
                      className="btn btn-sm"
                      disabled={bulkMarkBusy || markSel.size === 0}
                      onClick={() => runBulkMark('mark', { studentIds: [...markSel], status: st })}
                      title={`Mark selected as ${st}`}
                    >
                      Mark {st}
                    </button>
                  ))}
                  <button
                    className="btn btn-sm"
                    disabled={bulkMarkBusy || markSel.size === 0}
                    onClick={() => { setBulkExcuseReason(''); setBulkExcuseOpen(true); }}
                  >
                    Excuse selected
                  </button>
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={bulkMarkBusy}
                    onClick={markRemainingAbsent}
                    title="Mark all on-list students without attended/excused records as absent"
                  >
                    Mark remaining as absent
                  </button>
                </>
              )}
            </div>
          </div>
          {event.status !== 'active' && (
            <div className="alert alert-info" style={{ marginBottom: '0.75rem' }}>
              Bulk mark actions are available for active events. Reopen the event to apply bulk attendance changes.
            </div>
          )}
          <div className="card table-card">
            <table className="table">
              <thead>
                <tr>
                  <th className="w-check">
                    <input
                      type="checkbox"
                      checked={filteredStudents.length > 0 && filteredStudents.every((s) => markSel.has(s.id))}
                      onChange={() => {
                        const ids = filteredStudents.map((s) => s.id);
                        const allSelected = ids.length > 0 && ids.every((sid) => markSel.has(sid));
                        setMarkSel((prev) => {
                          const next = new Set(prev);
                          for (const sid of ids) { if (allSelected) next.delete(sid); else next.add(sid); }
                          return next;
                        });
                      }}
                      aria-label="Select filtered students"
                    />
                  </th>
                  <th>Student No</th>
                  <th>Name</th>
                  <th>Course</th>
                  <th className="right">Set Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredStudents.map((s) => {
                  const current = attendedByStudent[s.id]?.status;
                  return (
                    <tr key={s.id}>
                      <td>
                        <input type="checkbox" checked={markSel.has(s.id)} onChange={() => toggleMarkSel(s.id)} aria-label={`Select ${s.firstName} ${s.lastName}`} />
                      </td>
                      <td className="mono">{s.studentNo}</td>
                      <td className="strong">
                        {s.lastName}, {s.firstName}
                        {offListIds.has(s.id) && (
                          <span
                            className="pill pill-gray"
                            style={{ marginLeft: '0.5rem', verticalAlign: 'middle' }}
                            title="Not on the attendee list — marking them here adds them back"
                          >
                            Off list
                          </span>
                        )}
                      </td>
                      <td>{s.course || '—'}</td>
                      <td className="right">
                    <div className="seg">
                      {ALL_STATUSES.map((st) => (
                        <button
                          key={st}
                          className={`seg-btn ${current === st ? 'active' : ''}`}
                          onClick={() => setStatus(s, st)}
                          disabled={bulkMarkBusy}
                        >
                          {statusShort[st] || st[0].toUpperCase()}
                        </button>
                      ))}
                      <button
                        className={`seg-btn ${!current ? 'active' : ''}`}
                        onClick={() => setStatus(s, 'none')}
                        title="Clear"
                        disabled={bulkMarkBusy}
                      >
                        ✕
                      </button>
                    </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'attendees' && (
        <>
          <div className="alert alert-info">
            {attendees?.mode === 'all'
              ? 'Everyone attends this event (the default). Removing a student switches this event to a custom list; adding the last one back restores the default.'
              : `Custom attendee list — ${attendingCount} attending${excludedCount ? `, ${excludedCount} off the list` : ''} of ${rosterTotal} students.`}
            {excludedCount > 0
              ? ' Students off the list cannot check in, are not marked absent, and the event does not count for them in reports.'
              : ''}
          </div>

          <div className="card section-bulk-card" style={{ marginBottom: '0.75rem' }}>
            <div className="section-bulk-head">
              <div>
                <h4 style={{ margin: 0, fontSize: '0.95rem' }}>Add blocs to attendee list</h4>
                <p className="muted small" style={{ margin: '0.15rem 0 0' }}>
                  Select one or more blocs to add their members to this event’s attendee roster (existing exclusions for those members are removed).
                </p>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  multiple
                  value={selectedBlocIds.map(String)}
                  onChange={(e) => setSelectedBlocIds(Array.from(e.target.selectedOptions).map((o) => o.value))}
                  style={{ minWidth: 260, minHeight: 90 }}
                  aria-label="Select blocs"
                  disabled={busy || blocs.length === 0}
                >
                  {blocs.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}{b.memberCount != null ? ` (${b.memberCount})` : ''}{b.programName ? ` · ${b.programName}` : b.departmentName ? ` · ${b.departmentName}` : ''}
                    </option>
                  ))}
                </select>
                <button className="btn btn-sm btn-primary" disabled={busy || selectedBlocIds.length === 0} onClick={applySelectedBlocs}>
                  Apply bloc(s) ({selectedBlocIds.length})
                </button>
                <Link className="btn btn-sm" to="/blocs">Manage blocs</Link>
              </div>
            </div>
            {blocs.length === 0 && <p className="muted small" style={{ margin: '0.5rem 0 0' }}>No blocs available yet. Create blocs in the Blocs section to add groups quickly.</p>}
          </div>
          <div className="toolbar">
            <input
              className="search"
              placeholder="Search students…"
              value={attendeeSearch}
              onChange={(e) => setAttendeeSearch(e.target.value)}
            />
            <select
              value={attendeeSection}
              onChange={(e) => setAttendeeSection(e.target.value)}
              aria-label="Filter by section"
              title="Filter attendees by section"
            >
              <option value="">All sections</option>
              {sectionOptions.map((sec) => (
                <option key={sec} value={sec}>{sec}</option>
              ))}
            </select>
            <div className="toolbar-actions">
              <button
                className="btn btn-sm"
                disabled={busy || selOnList.length === 0}
                onClick={() => updateAttendees(selOnList, false)}
              >
                Remove selected ({selOnList.length})
              </button>
              <button
                className="btn btn-sm"
                disabled={busy || selOffList.length === 0}
                onClick={() => updateAttendees(selOffList, true)}
              >
                Add selected ({selOffList.length})
              </button>
              <button
                className="btn btn-sm btn-primary"
                disabled={busy || attendeeSel.size === 0}
                onClick={onlyTheseAttend}
                title="Keep only the ticked students — everyone else is removed from this event"
              >
                Only selected attend ({attendeeSel.size})
              </button>
              <button className="btn btn-sm btn-danger" disabled={busy || excludedCount === 0} onClick={restoreAllAttendees}>
                Restore all attendees
              </button>
            </div>
          </div>
          {sectionGroups.length > 0 && (
            <div className="card section-bulk-card">
              <div className="section-bulk-head">
                <div>
                  <h4 style={{ margin: 0, fontSize: '0.95rem' }}>Manage by section</h4>
                  <p className="muted small" style={{ margin: '0.15rem 0 0' }}>
                    Add, remove, or limit attendees by whole section without selecting students one by one.
                  </p>
                </div>
              </div>
              <div className="section-bulk-list">
                {sectionGroups.map((g) => (
                  <div key={g.section} className="section-bulk-row">
                    <div className="section-bulk-info">
                      <div className="section-bulk-name">{g.section}</div>
                      <div className="muted small">{g.total} student(s) · {g.onIds.length} attending · {g.offIds.length} not attending</div>
                    </div>
                    <div className="section-bulk-actions">
                      <button className="btn btn-sm" disabled={busy || g.ids.length === 0} onClick={() => { setAttendeeSection(g.section); selectSectionIds(g.ids); }}>
                        Select
                      </button>
                      <button className="btn btn-sm" disabled={busy || g.offIds.length === 0} onClick={() => updateAttendees(g.offIds, true)}>
                        Add section
                      </button>
                      <button className="btn btn-sm" disabled={busy || g.onIds.length === 0} onClick={() => updateAttendees(g.onIds, false)}>
                        Remove section
                      </button>
                      <button className="btn btn-sm btn-primary" disabled={busy || g.ids.length === 0} onClick={() => onlySectionAttend(g.section)}>
                        Only this section
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {attendeeSection && (
            <div className="toolbar" style={{ marginTop: '-0.25rem' }}>
              <div className="muted small" style={{ alignSelf: 'center' }}>
                Filtered: Section <strong>{attendeeSection}</strong> ({sectionIds.length} student(s))
              </div>
              <div className="toolbar-actions">
                <button className="btn btn-sm" disabled={busy || sectionIds.length === 0} onClick={() => selectSectionIds(sectionIds)}>
                  Select filtered section
                </button>
              </div>
            </div>
          )}
          <div className="card table-card">
            <table className="table">
              <thead>
                <tr>
                  <th className="w-check">
                    <input
                      type="checkbox"
                      checked={allShownSelected}
                      onChange={() => toggleAttendeeShown(filteredAttendeeRows)}
                      aria-label="Select all shown"
                    />
                  </th>
                  <th>Student No</th>
                  <th>Name</th>
                  <th>Course</th>
                  <th>Section</th>
                  <th>Status</th>
                  <th className="right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredAttendeeRows.length === 0 && (
                  <tr><td colSpan={7} className="muted center">No students match.</td></tr>
                )}
                {filteredAttendeeRows.map((s) => (
                  <tr key={s.studentId} className={s.attending ? '' : 'row-off'}>
                    <td>
                      <input
                        type="checkbox"
                        checked={attendeeSel.has(s.studentId)}
                        onChange={() => toggleAttendee(s.studentId)}
                        aria-label={`Select ${s.firstName} ${s.lastName}`}
                      />
                    </td>
                    <td className="mono">{s.studentNo}</td>
                    <td className="strong">{s.lastName}, {s.firstName}</td>
                    <td>{s.course || '—'}</td>
                    <td>{s.section || '—'}</td>
                    <td>
                      {s.attending ? (
                        <span className="pill pill-green">Attending</span>
                      ) : (
                        <span className="pill pill-gray">Not attending</span>
                      )}
                    </td>
                    <td className="right">
                      {s.attending ? (
                        <button
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => updateAttendees([s.studentId], false)}
                        >
                          Remove
                        </button>
                      ) : (
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => updateAttendees([s.studentId], true)}
                        >
                          Add
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {showQr && <EventQrModal event={event} onClose={() => setShowQr(false)} />}

      {showContinue && (
        <Modal
          title="Add continuation day"
          onClose={() => setShowContinue(false)}
          footer={
            <>
              <button className="btn" onClick={() => setShowContinue(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={addContinuation} disabled={busy}>
                {busy ? 'Adding…' : 'Add day'}
              </button>
            </>
          }
        >
          <form className="form grid-form" onSubmit={(e) => { e.preventDefault(); addContinuation(); }}>
            <label className="span-2">
              Title (optional)
              <input value={continueForm.name} onChange={(e) => setContinueForm({ ...continueForm, name: e.target.value })} placeholder={event.seriesName || event.name} />
            </label>
            <label className="span-2">
              Date *
              <input type="date" value={continueForm.eventDate} onChange={(e) => setContinueForm({ ...continueForm, eventDate: e.target.value })} required />
            </label>
            <label>
              Start Time
              <input type="time" value={continueForm.startTime} onChange={(e) => setContinueForm({ ...continueForm, startTime: e.target.value })} />
            </label>
            <label>
              End Time
              <input type="time" value={continueForm.endTime} onChange={(e) => setContinueForm({ ...continueForm, endTime: e.target.value })} />
            </label>
            <p className="muted small span-2">Attendee exclusions from the first day of this series will be copied to the new day.</p>
          </form>
        </Modal>
      )}
      {pdfModal && (
        <Modal
          wide
          title="Export attendance PDF"
          onClose={() => !pdfBusy && setPdfModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setPdfModal(null)} disabled={pdfBusy}>Cancel</button>
              <button className="btn btn-primary" onClick={runEventPdfExport} disabled={pdfBusy}>
                {pdfBusy ? 'Preparing PDF…' : 'Export PDF'}
              </button>
            </>
          }
        >
          <div className="form grid-form">
            <section className="event-form-section span-2">
              <div className="event-form-section-head">
                <h4>Roster scope & criteria</h4>
                <p className="muted small">Export a specific list of attendees/students for this event using flexible filters (section, bloc, year level, course/program, status, selection).</p>
              </div>
            </section>

            <label>
              <span>Roster scope</span>
              <select value={pdfModal.roster} onChange={(e) => setPdfModal((m) => ({ ...m, roster: e.target.value }))}>
                <option value="attending">Attending/on-list only (recommended)</option>
                <option value="all">All scoped students (including off-list)</option>
                <option value="not-attending">Not attending/off-list only</option>
                <option value="selected">Selected attendees (from Attendees tab checkboxes)</option>
              </select>
            </label>
            <label>
              <span>Bloc</span>
              <select value={pdfModal.blocId} onChange={(e) => setPdfModal((m) => ({ ...m, blocId: e.target.value }))}>
                <option value="">All blocs / no bloc filter</option>
                {blocs.map((b) => <option key={b.id} value={b.id}>{b.name}{b.memberCount != null ? ` (${b.memberCount})` : ''}</option>)}
              </select>
            </label>
            <label>
              <span>Section</span>
              <select value={pdfModal.section} onChange={(e) => setPdfModal((m) => ({ ...m, section: e.target.value }))}>
                <option value="">All sections</option>
                {pdfModal.sections.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>
              <span>Course / Program</span>
              <select value={pdfModal.course} onChange={(e) => setPdfModal((m) => ({ ...m, course: e.target.value }))}>
                <option value="">All courses/programs</option>
                {pdfModal.courses.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>
              <span>Year level</span>
              <select value={pdfModal.yearLevel} onChange={(e) => setPdfModal((m) => ({ ...m, yearLevel: e.target.value }))}>
                <option value="">All year levels</option>
                {pdfModal.years.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label className="checkbox" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={!!pdfModal.includePending} onChange={(e) => setPdfModal((m) => ({ ...m, includePending: e.target.checked }))} />
              <span>Include pending (no recorded status yet)</span>
            </label>
            {pdfModal.roster === 'all' && (
              <label className="checkbox span-2">
                <input type="checkbox" checked={!!pdfModal.includeNotAttending} onChange={(e) => setPdfModal((m) => ({ ...m, includeNotAttending: e.target.checked }))} />
                <span>Include off-list/not-attending rows (when no status filter is selected)</span>
              </label>
            )}

            <section className="event-form-section span-2" style={{ marginBottom: 0 }}>
              <div className="event-form-section-head">
                <h4>Status filters (optional)</h4>
                <p className="muted small">Select one or more statuses to export only matching rows. Leave all unchecked to include statuses based on scope/options above.</p>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem 1rem', flexWrap: 'wrap' }}>
                {[
                  ['early', 'Early'],
                  ['on-time', 'On-time'],
                  ['present', 'Present'],
                  ['late', 'Late'],
                  ['excused', 'Excused'],
                  ['absent', 'Absent'],
                  ['pending', 'Pending'],
                  ['not-attending', 'Not attending'],
                ].map(([val, label]) => (
                  <label key={val} className="checkbox">
                    <input
                      type="checkbox"
                      checked={pdfModal.statuses.has(val)}
                      onChange={(e) => setPdfModal((m) => {
                        const next = new Set(m.statuses);
                        if (e.target.checked) next.add(val); else next.delete(val);
                        return { ...m, statuses: next };
                      })}
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </section>

            <div className="alert alert-info span-2" style={{ marginBottom: 0 }}>
              Tip: Use the <strong>Attendees</strong> tab to select specific students/sections first, then choose <strong>Selected attendees</strong>. Bloc filter uses current bloc membership.
            </div>
          </div>
        </Modal>
      )}

      {bulkExcuseOpen && (
        <Modal
          title={`Excuse selected students (${markSel.size})`}
          onClose={() => setBulkExcuseOpen(false)}
          footer={
            <>
              <button className="btn" onClick={() => setBulkExcuseOpen(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={confirmBulkExcuse} disabled={!bulkExcuseReason.trim() || bulkMarkBusy}>
                {bulkMarkBusy ? 'Saving…' : 'Excuse selected'}
              </button>
            </>
          }
        >
          <form className="form" onSubmit={(e) => { e.preventDefault(); confirmBulkExcuse(); }}>
            <label>
              Reason
              <textarea
                value={bulkExcuseReason}
                onChange={(e) => setBulkExcuseReason(e.target.value)}
                rows={3}
                placeholder="e.g. Official school activity, approved excuse…"
                autoFocus
              />
            </label>
            <p className="muted small">The same reason will be applied to all selected students (Deceased/Dropped/LOA students remain auto-excused by status).</p>
          </form>
        </Modal>
      )}

      {excuseFor && (
        <Modal
          title={`Mark excused — ${excuseFor.firstName || ''} ${excuseFor.lastName || ''}`.trim()}
          onClose={() => setExcuseFor(null)}
          footer={
            <>
              <button className="btn" onClick={() => setExcuseFor(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={confirmExcuse} disabled={!excuseReason.trim()}>
                Mark excused
              </button>
            </>
          }
        >
          <form className="form" onSubmit={(e) => { e.preventDefault(); confirmExcuse(); }}>
            <label>
              Reason
              <textarea
                value={excuseReason}
                onChange={(e) => setExcuseReason(e.target.value)}
                rows={3}
                placeholder="e.g. Medical certificate, official school activity…"
                autoFocus
              />
            </label>
            <p className="muted small">The reason is stored on the record and included in exports.</p>
          </form>
        </Modal>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function ConsolidateStat({ label, value }) {
  return (
    <div className="consolidate-stat">
      <div className="consolidate-value">{value}</div>
      <div className="consolidate-label">{label}</div>
    </div>
  );
}

function EventQrModal({ event, onClose }) {
  const url = `${window.location.origin}/checkin/${event.checkinCode}`;
  return (
    <Modal
      title="Event Check-in QR"
      onClose={onClose}
      footer={<button className="btn btn-primary" onClick={() => window.print()}>Print</button>}
    >
      <div className="qr-display">
        <QRCodeCanvas value={url} size={220} level="M" includeMargin />
        <div className="qr-name">{event.name}</div>
        <div className="muted small">Students scan to open the check-in page.</div>
      </div>
      <p className="center">
        <span className="mono code-box">{event.checkinCode}</span>
      </p>
      <p className="muted small center">Or share this code: students visit the check-in page and enter their student number.</p>
    </Modal>
  );
}
