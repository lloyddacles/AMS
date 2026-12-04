import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { phaseOf, EVENT_PHASES } from '../eventStatus.js';
import { useDialog } from '../dialogs.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import StatCard from '../components/StatCard.jsx';
import Spinner from '../components/Spinner.jsx';

const emptyForm = {
  name: '',
  description: '',
  location: '',
  eventDate: '',
  startTime: '',
  endTime: '',
  status: 'active',
  requireStudentConfirm: false,
  autoConfirm: false,
  termId: '',
  departmentId: '',
  programId: '',
};

const EVENT_TEMPLATE_KEY = 'attendx_event_templates_v1';

function loadEventTemplates() {
  try {
    const raw = localStorage.getItem(EVENT_TEMPLATE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveEventTemplates(items) {
  try { localStorage.setItem(EVENT_TEMPLATE_KEY, JSON.stringify(items)); } catch {}
}

function formatEventTime(t) {
  if (!t) return '';
  const [h, m] = String(t).split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return String(t);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function generateEventDescription(form) {
  const name = String(form?.name || '').trim();
  if (!name) return '';
  const location = String(form?.location || '').trim();
  const date = String(form?.eventDate || '').trim();
  const start = formatEventTime(form?.startTime);
  const end = formatEventTime(form?.endTime);
  const lower = name.toLowerCase();

  let purpose = 'attendance will be recorded for all expected participants';
  if (/assembly|flag|ceremony/.test(lower)) purpose = 'students are expected to attend and participate in the scheduled program';
  else if (/meeting|orientation|briefing|seminar|workshop|training/.test(lower)) purpose = 'participants are expected to attend for important updates and instructions';
  else if (/exam|test|quiz|assessment/.test(lower)) purpose = 'attendance will be monitored to ensure all participants are accounted for';
  else if (/class|lecture|lesson/.test(lower)) purpose = 'attendance and participation will be recorded for this session';
  else if (/practice|rehearsal|drill/.test(lower)) purpose = 'participants are required to attend for preparation and coordination';
  else if (/cleanup|outreach|activity|program|event|celebration/.test(lower)) purpose = 'participants are encouraged to attend and take part in the scheduled activities';

  const parts = [`${name} is scheduled`];
  if (date) parts.push(`on ${date}`);
  if (start && end) parts.push(`from ${start} to ${end}`);
  else if (start) parts.push(`starting at ${start}`);
  if (location) parts.push(`at ${location}`);

  const first = `${parts.join(' ')}.`;
  const second = `During this event, ${purpose}.`;
  const third = 'Please arrive on time, bring any required materials, and follow the instructions provided by the organizers or staff.';
  return [first, second, third].join(' ');
}

export default function Events() {
  const { confirm, notify } = useDialog();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [events, setEvents] = useState([]);
  const [archivedEvents, setArchivedEvents] = useState([]);
  const [view, setView] = useState('events');
  const [terms, setTerms] = useState([]);
  const [academic, setAcademic] = useState({ departments: [], programs: [] });
  const [termFilter, setTermFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [scopeModal, setScopeModal] = useState(null); // { departmentId, programId, saving, error }
  const [pdfExport, setPdfExport] = useState(null); // { event, attendance, blocs, options, busy, loading }
  const [eventTemplates, setEventTemplates] = useState(() => loadEventTemplates());
  const [templateSelect, setTemplateSelect] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [templateDefaultBlocIds, setTemplateDefaultBlocIds] = useState([]);
  const [templateBlocs, setTemplateBlocs] = useState([]);
  const [quickBlocModal, setQuickBlocModal] = useState(null); // { event, blocs, blocIds, busy, error }

  async function load() {
    setLoading(true);
    try {
      const [evs, archs, tms, acad] = await Promise.all([
        api.getEvents(),
        api.getEvents(undefined, { archived: 1 }),
        api.getTerms(),
        api.getAcademicStructure().catch(() => ({ departments: [], programs: [] })),
      ]);
      setEvents(evs);
      setArchivedEvents(archs);
      setTerms(tms);
      setAcademic(acad || { departments: [], programs: [] });
      setError('');
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!editing) return;
    let alive = true;
    api.getBlocs().then((rows) => { if (alive) setTemplateBlocs(Array.isArray(rows) ? rows : []); }).catch(() => { if (alive) setTemplateBlocs([]); });
    return () => { alive = false; };
  }, [editing]);

  function openCreate() {
    setEditing({});
    setView('events');
    const current = terms.find((t) => Number(t.isCurrent) === 1);
    setForm({
      ...emptyForm,
      termId: current ? String(current.id) : '',
      departmentId: !isAdmin && user?.departmentId ? String(user.departmentId) : '',
      programId: !isAdmin && user?.programId ? String(user.programId) : '',
    });
    setFormError('');
    setTemplateSelect('');
    setTemplateName('');
    setTemplateDefaultBlocIds([]);
  }

  function openEdit(ev) {
    setEditing(ev);
    setForm({
      name: ev.name,
      description: ev.description || '',
      location: ev.location || '',
      eventDate: ev.eventDate,
      startTime: ev.startTime || '',
      endTime: ev.endTime || '',
      status: ev.status,
      requireStudentConfirm: !!ev.requireStudentConfirm,
      autoConfirm: !!ev.autoConfirm,
      termId: ev.termId ? String(ev.termId) : '',
      departmentId: ev.departmentId ? String(ev.departmentId) : '',
      programId: ev.programId ? String(ev.programId) : '',
    });
    setFormError('');
    setTemplateSelect('');
    setTemplateName('');
    setTemplateDefaultBlocIds([]);
  }

  function applyTemplate(tpl) {
    if (!tpl) return;
    setForm((f) => ({
      ...f,
      name: tpl.namePattern || tpl.name || f.name,
      description: tpl.description || '',
      location: tpl.location || '',
      startTime: tpl.startTime || '',
      endTime: tpl.endTime || '',
      status: tpl.status || f.status || 'active',
      requireStudentConfirm: !!tpl.requireStudentConfirm,
      autoConfirm: !!tpl.autoConfirm,
      termId: tpl.termId ? String(tpl.termId) : f.termId,
      departmentId: tpl.departmentId ? String(tpl.departmentId) : (!isAdmin && user?.departmentId ? String(user.departmentId) : f.departmentId),
      programId: tpl.programId ? String(tpl.programId) : (!isAdmin && user?.programId ? String(user.programId) : f.programId),
      // keep selected date as-is for convenience
    }));
    setTemplateDefaultBlocIds(Array.isArray(tpl.defaultBlocIds) ? tpl.defaultBlocIds.map(String) : []);
  }

  function persistTemplate() {
    const name = String(templateName || '').trim() || String(form.name || '').trim();
    if (!name) {
      setFormError('Enter a template name or event name before saving a template.');
      return;
    }
    const tpl = {
      id: `tpl_${Date.now()}`,
      templateName: String(templateName || name).trim(),
      namePattern: form.name || '',
      description: form.description || '',
      location: form.location || '',
      startTime: form.startTime || '',
      endTime: form.endTime || '',
      status: form.status || 'active',
      requireStudentConfirm: !!form.requireStudentConfirm,
      autoConfirm: !!form.autoConfirm,
      termId: form.termId || '',
      departmentId: form.departmentId || '',
      programId: form.programId || '',
      defaultBlocIds: templateDefaultBlocIds.map(Number).filter(Number.isFinite),
      savedAt: new Date().toISOString(),
    };
    const next = [tpl, ...eventTemplates.filter((t) => t.templateName !== tpl.templateName)].slice(0, 30);
    setEventTemplates(next);
    saveEventTemplates(next);
    setTemplateSelect(tpl.id);
    notify({ title: 'Template saved', message: `Saved "${tpl.templateName}" for quick event creation.` }).catch(() => {});
  }

  function removeSelectedTemplate() {
    if (!templateSelect) return;
    const next = eventTemplates.filter((t) => t.id !== templateSelect);
    setEventTemplates(next);
    saveEventTemplates(next);
    setTemplateSelect('');
    setTemplateDefaultBlocIds([]);
  }

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setFormError('');
    try {
      const payload = {
        ...form,
        termId: form.termId ? Number(form.termId) : null,
        departmentId: form.departmentId ? Number(form.departmentId) : null,
        programId: form.programId ? Number(form.programId) : null,
      };
      let createdEvent = null;
      if (editing?.id) await api.updateEvent(editing.id, payload);
      else createdEvent = await api.createEvent(payload);
      const wasEdit = Boolean(editing?.id);

      // Optional quick-win: apply template default blocs to newly created event.
      let blocMsg = '';
      if (!wasEdit && createdEvent?.id && templateDefaultBlocIds.length) {
        try {
          const res = await api.applyEventBlocs(createdEvent.id, templateDefaultBlocIds.map(Number).filter(Number.isFinite));
          blocMsg = ` Applied ${templateDefaultBlocIds.length} default bloc(s) (${res?.added || 0} member(s) added to attendee list).`;
        } catch (blocErr) {
          blocMsg = ` Event created, but default bloc application failed: ${blocErr.message || 'unknown error'}.`;
        }
      }

      setEditing(null);
      setTemplateDefaultBlocIds([]);
      await load();
      await notify({ title: wasEdit ? 'Event updated' : 'Event created', message: (wasEdit ? 'Event details were saved successfully.' : 'The event was created successfully.') + blocMsg });
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove(ev) {
    const ok = await confirm({ title: 'Delete event', message: `Delete event "${ev.name}"? Attendance records for it will also be removed.`, confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      await api.deleteEvent(ev.id);
      await load();
      await notify({ title: 'Event deleted', message: `"${ev.name}" was deleted successfully.` });
    } catch (e) {
      await notify({ title: 'Action failed', message: e.message || 'Unable to delete the event.' });
    }
  }

  async function archive(ev) {
    const ok = await confirm({ title: 'Archive event', message: `Archive "${ev.name}"?\n\nIt moves to the Archived section. Attendance and reports keep it.`, confirmLabel: 'Archive' });
    if (!ok) return;
    try {
      await api.archiveEvent(ev.id);
      await load();
      await notify({ title: 'Event archived', message: `"${ev.name}" was archived successfully.` });
    } catch (e) {
      await notify({ title: 'Action failed', message: e.message || 'Unable to archive the event.' });
    }
  }

  async function unarchive(ev) {
    try {
      await api.unarchiveEvent(ev.id);
      await load();
      await notify({ title: 'Event restored', message: `"${ev.name}" was restored from archive.` });
    } catch (e) {
      await notify({ title: 'Action failed', message: e.message || 'Unable to restore the event.' });
    }
  }

  async function quickClose(ev) {
    const ok = await confirm({ title: 'Close event', message: `Close "${ev.name}" and consolidate attendance?\n\nEvery student without a check-in will be marked absent and the final report will be locked.`, confirmLabel: 'Close event' });
    if (!ok) return;
    try {
      await api.closeEvent(ev.id);
      await load();
      await notify({ title: 'Event closed', message: `"${ev.name}" was closed and attendance consolidated.` });
    } catch (e) {
      await notify({ title: 'Action failed', message: e.message || 'Unable to close the event.' });
    }
  }

  async function openQuickBlocModal(ev) {
    setQuickBlocModal({ event: ev, blocs: [], blocIds: [], busy: false, error: '', loading: true });
    try {
      const blocs = await api.getBlocs().catch(() => []);
      setQuickBlocModal({ event: ev, blocs: Array.isArray(blocs) ? blocs : [], blocIds: [], busy: false, error: '', loading: false });
    } catch (e) {
      setQuickBlocModal({ event: ev, blocs: [], blocIds: [], busy: false, error: e.message || 'Unable to load blocs.', loading: false });
    }
  }

  async function applyQuickBlocs() {
    if (!quickBlocModal?.event || !quickBlocModal.blocIds?.length) return;
    setQuickBlocModal((m) => ({ ...m, busy: true, error: '' }));
    try {
      const res = await api.applyEventBlocs(quickBlocModal.event.id, quickBlocModal.blocIds.map(Number).filter(Number.isFinite));
      const evName = quickBlocModal.event.name;
      setQuickBlocModal(null);
      await load();
      await notify({ title: 'Bloc(s) applied', message: `Added ${res?.added || 0} member(s) to "${evName}".` });
    } catch (e) {
      setQuickBlocModal((m) => m ? ({ ...m, busy: false, error: e.message || 'Unable to apply blocs.' }) : m);
    }
  }

  async function openEventPdfExport(ev) {
    setPdfExport({ event: ev, attendance: [], blocs: [], options: null, busy: false, loading: true, error: '' });
    try {
      const [eventDetail, attendance, blocList] = await Promise.all([
        api.getEvent(ev.id).catch(() => ev),
        api.getEventAttendance(ev.id),
        api.getBlocs().catch(() => []),
      ]);
      const att = Array.isArray(attendance) ? attendance : [];
      const sections = [...new Set(att.map((r) => String(r.section || '').trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      const courses = [...new Set(att.map((r) => String(r.course || '').trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      const years = [...new Set(att.map((r) => String(r.yearLevel || '').trim()).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
      setPdfExport({
        event: eventDetail || ev,
        attendance: att,
        blocs: Array.isArray(blocList) ? blocList : [],
        busy: false,
        loading: false,
        error: '',
        options: {
          roster: 'attending',
          section: '',
          course: '',
          yearLevel: '',
          blocId: '',
          statuses: new Set(),
          includePending: false,
          includeNotAttending: false,
          sections,
          courses,
          years,
        },
      });
    } catch (e) {
      setPdfExport((s) => s ? ({ ...s, loading: false, error: e.message || 'Unable to load event export data.' }) : s);
    }
  }

  async function runEventPdfExport() {
    if (!pdfExport?.options || !pdfExport?.event) return;
    setPdfExport((s) => ({ ...s, busy: true, error: '' }));
    try {
      const m = pdfExport.options;
      let rows = Array.isArray(pdfExport.attendance) ? [...pdfExport.attendance] : [];
      const labels = [];

      if (m.blocId) {
        const bloc = pdfExport.blocs.find((b) => String(b.id) === String(m.blocId));
        const membersRes = await api.getBlocMembers(m.blocId);
        const memberIds = new Set((membersRes?.members || []).map((x) => Number(x.studentId)));
        rows = rows.filter((r) => memberIds.has(Number(r.studentId)));
        labels.push(`Bloc: ${bloc?.name || m.blocId}`);
      }

      if (m.roster === 'attending') {
        rows = rows.filter((r) => r.attending !== false);
        labels.push('Attending/on-list only');
      } else if (m.roster === 'not-attending') {
        rows = rows.filter((r) => r.attending === false);
        labels.push('Not attending/off-list only');
      } else {
        labels.push('All scoped students');
      }

      if (m.section) { rows = rows.filter((r) => String(r.section || '').trim() === m.section); labels.push(`Section: ${m.section}`); }
      if (m.course) { rows = rows.filter((r) => String(r.course || '').trim() === m.course); labels.push(`Course/Program: ${m.course}`); }
      if (m.yearLevel) { rows = rows.filter((r) => String(r.yearLevel || '').trim() === m.yearLevel); labels.push(`Year level: ${m.yearLevel}`); }

      if (m.statuses && m.statuses.size) {
        const wanted = new Set([...m.statuses].map(String));
        rows = rows.filter((r) => {
          if (r.attending === false) return wanted.has('not-attending');
          const cls = r.classification || 'pending';
          return wanted.has(cls);
        });
        labels.push(`Status: ${[...wanted].join(', ')}`);
      } else {
        if (!m.includeNotAttending && m.roster === 'all') {
          rows = rows.filter((r) => r.attending !== false);
          labels.push('Excluded off-list rows');
        }
        if (!m.includePending) {
          rows = rows.filter((r) => r.attending === false || r.classification);
        } else if (m.roster !== 'not-attending') {
          labels.push('Includes pending');
        }
      }

      rows.sort((a, b) => {
        const c = String(a.lastName || '').localeCompare(String(b.lastName || ''), undefined, { sensitivity: 'base' });
        if (c !== 0) return c;
        return String(a.firstName || '').localeCompare(String(b.firstName || ''), undefined, { sensitivity: 'base' });
      });

      const { exportEventPdf } = await import('../pdf.js');
      exportEventPdf(pdfExport.event, rows, null, {
        scopeLabel: labels.join(' · ') || 'Filtered attendance list',
        criteriaLabel: labels.join(' · ') || 'Filtered attendance list',
        fileSuffix: labels.slice(0, 2).join('-') || 'filtered',
        includeSection: true,
        includeYearLevel: true,
      });
      setPdfExport(null);
      await notify({ title: 'PDF exported', message: `Exported ${rows.length} student(s) for "${pdfExport.event.name}".` });
    } catch (e) {
      setPdfExport((s) => s ? ({ ...s, busy: false, error: e.message || 'Unable to export PDF.' }) : s);
    }
  }

  function toggleSelect(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function runBulk(action) {
    const ids = [...selected];
    if (ids.length === 0) return;
    const count = `${ids.length} event${ids.length === 1 ? '' : 's'}`;
    if (action === 'close') {
      const ok = await confirm({ title: 'Close events', message: `Close ${count}?\n\nMissing students will be marked absent and the event summary locked.`, confirmLabel: 'Close events' });
      if (!ok) return;
    }
    if (action === 'reopen') {
      const ok = await confirm({ title: 'Reopen events', message: `Reopen ${count}?\n\nAuto-recorded absences for those events will be cleared.`, confirmLabel: 'Reopen events' });
      if (!ok) return;
    }
    if (action === 'archive') {
      const ok = await confirm({ title: 'Archive events', message: `Archive ${count}?\n\nOnly closed events can be archived.`, confirmLabel: 'Archive' });
      if (!ok) return;
    }

    setBulkBusy(true);
    try {
      const res = await api.bulkEvents(ids, action);
      setSelected(new Set());
      await load();
      const skipped = res.skipped || [];
      let message = `${res.updated?.length || 0} event(s) updated.`;
      let details = '';
      if (skipped.length) {
        details = `Skipped ${skipped.length}:\n` +
          skipped.slice(0, 8).map((s) => `• ${s.name}: ${s.reason}`).join('\n') +
          (skipped.length > 8 ? `\n…and ${skipped.length - 8} more` : '');
      }
      await notify({ title: 'Bulk action completed', message, details });
    } catch (e) {
      await notify({ title: 'Action failed', message: e.message || 'Unable to complete the bulk action.' });
    } finally {
      setBulkBusy(false);
    }
  }

  const list = view === 'archived' ? archivedEvents : events;
  const visible = termFilter ? list.filter((e) => String(e.termId) === termFilter) : list;
  const visibleIds = visible.map((e) => e.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));

  // Keep the selection limited to events that still exist, and clear it when
  // switching between the events and archived tabs.
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const ids = new Set([...events, ...archivedEvents].map((e) => e.id));
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [events, archivedEvents]);

  useEffect(() => {
    setSelected(new Set());
  }, [view]);

  function toggleSelectVisible() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) visibleIds.forEach((id) => next.delete(id));
      else visibleIds.forEach((id) => next.add(id));
      return next;
    });
  }

  const scopePrograms = (deptId) => {
    const did = Number(deptId || 0);
    if (!did) return academic.programs || [];
    return (academic.programs || []).filter((p) => Number(p.departmentId) === did);
  };

  async function saveBulkScope(e) {
    e.preventDefault();
    if (!scopeModal) return;
    setScopeModal((m) => ({ ...m, saving: true, error: '' }));
    try {
      const ids = [...selected];
      const res = await api.bulkSetEventScope(ids, {
        departmentId: scopeModal.departmentId || null,
        programId: scopeModal.programId || null,
      });
      setScopeModal(null);
      setSelected(new Set());
      await load();
      await notify({ title: 'Event scope updated', message: `Updated scope for ${res.updated || ids.length} event(s).` });
    } catch (err) {
      setScopeModal((m) => m ? ({ ...m, saving: false, error: err.message || 'Unable to update event scope.' }) : m);
    }
  }

  const activeCount = events.filter((e) => e.status === 'active').length;
  const recurringCount = events.filter((e) => e.scheduleId).length;
  const seriesCount = events.filter((e) => e.seriesId).length;

  return (
    <div className="page events-page">
      <PageHeader
        eyebrow="Attendance events"
        title={view === 'archived' ? 'Archived Events' : 'Events'}
        subtitle={
          `${visible.length} event${visible.length === 1 ? '' : 's'}`
          + (termFilter ? ` in ${terms.find((t) => String(t.id) === termFilter)?.name || 'term'}` : '')
          + (view === 'archived' ? ' · closed and filed away' : ' · manage schedules, check-ins, and attendance')
        }
        actions={<button className="btn btn-primary" onClick={openCreate}>+ Add Event</button>}
      />

      <div className="stat-grid">
        <StatCard icon="calendar" accent="blue" label="Total events" value={events.length} hint="In the main list" />
        <StatCard icon="live" accent="green" label="Active" value={activeCount} hint="Check-in open" />
        <StatCard icon="repeat" accent="purple" label="Recurring" value={recurringCount} hint="From schedules" />
        <StatCard icon="layers" accent="amber" label="Series" value={seriesCount} hint="Multi-day events" />
      </div>

      <div className="card events-controls">
        <div className="events-controls-main">
          <div className="tabs">
            <button className={view === 'events' ? 'active' : ''} onClick={() => setView('events')}>
              Events <span className="tab-count">{events.length}</span>
            </button>
            <button className={view === 'archived' ? 'active' : ''} onClick={() => setView('archived')}>
              Archived <span className="tab-count">{archivedEvents.length}</span>
            </button>
          </div>
          <div className="events-controls-right">
            {visible.length > 0 && (
              <label className="events-select-all">
                <input type="checkbox" checked={allVisibleSelected} onChange={toggleSelectVisible} />
                <span>Select all shown</span>
              </label>
            )}
            {terms.length > 0 && (
              <label className="events-term-filter">
                <span className="events-filter-label">Term</span>
                <select className="term-filter" value={termFilter} onChange={(e) => setTermFilter(e.target.value)}>
                  <option value="">All terms</option>
                  {terms.map((t) => (
                    <option key={t.id} value={t.id}>{t.name}{Number(t.isCurrent) === 1 ? ' (current)' : ''}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
        {selected.size > 0 && (
          <div className="events-bulk-bar">
            <div className="events-bulk-info">
              <span className="events-bulk-count">{selected.size}</span>
              <span>event{selected.size === 1 ? '' : 's'} selected</span>
            </div>
            <div className="events-bulk-actions">
              {view === 'archived' ? (
                <button className="btn btn-sm" onClick={() => runBulk('unarchive')} disabled={bulkBusy}>
                  {bulkBusy ? 'Working…' : 'Unarchive'}
                </button>
              ) : (
                <>
                  <button className="btn btn-sm btn-primary" onClick={() => runBulk('close')} disabled={bulkBusy}>
                    {bulkBusy ? 'Working…' : 'Close'}
                  </button>
                  <button className="btn btn-sm" onClick={() => runBulk('reopen')} disabled={bulkBusy}>Reopen</button>
                  <button className="btn btn-sm" onClick={() => runBulk('archive')} disabled={bulkBusy}>Archive</button>
                  {isAdmin && (
                    <button className="btn btn-sm" onClick={() => setScopeModal({ departmentId: '', programId: '', saving: false, error: '' })} disabled={bulkBusy}>
                      Set scope
                    </button>
                  )}
                </>
              )}
              <button className="btn btn-sm btn-ghost-light" onClick={() => setSelected(new Set())} disabled={bulkBusy}>Clear</button>
            </div>
          </div>
        )}
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {loading && <div className="card"><Spinner label="Loading events…" size="lg" variant="panel" /></div>}

      {!loading && visible.length === 0 && view === 'events' && (
        <div className="empty card events-empty">
          <div className="events-empty-icon">★</div>
          <h3>No events{termFilter ? ' for this term' : ' yet'}</h3>
          <p className="muted">Create an event, or set up a recurring schedule to generate them automatically.</p>
          <button className="btn btn-primary" onClick={openCreate}>+ Create your first event</button>
        </div>
      )}

      {!loading && visible.length === 0 && view === 'archived' && (
        <div className="empty card events-empty">
          <div className="events-empty-icon">⭳</div>
          <h3>Nothing archived{termFilter ? ' for this term' : ''}</h3>
          <p className="muted">Close an event, then archive it to keep the main list tidy. Archived events keep their attendance and still appear in reports.</p>
          <button className="btn" onClick={() => setView('events')}>Back to events</button>
        </div>
      )}

      <div className="event-grid">
        {visible.map((ev) => {
          const rate = ev.totalStudents ? Math.round((ev.attendanceCount / ev.totalStudents) * 100) : 0;
          const phase = phaseOf(ev);
          const phaseMeta = EVENT_PHASES[phase] || EVENT_PHASES.active;
          const isArchived = view === 'archived';
          const checked = selected.has(ev.id);
          return (
            <div key={ev.id} className={`card event-card event-card-v2${isArchived ? ' archived' : ''}${checked ? ' is-selected' : ''}`}>
              <div className="event-card-top">
                <label className="event-select" title="Select event">
                  <input type="checkbox" checked={checked} onChange={() => toggleSelect(ev.id)} />
                </label>
                <div className="event-card-badges">
                  {isArchived ? (
                    <span className="pill pill-gray">Archived</span>
                  ) : (
                    <span className={`pill ${phaseMeta.pill}`}>{phaseMeta.label}</span>
                  )}
                  {ev.scheduleId ? <span className="pill pill-cyan">↻ Recurring</span> : <span className="pill pill-gray">One-off</span>}
                </div>
              </div>

              <div className="event-card-body">
                <h3 className="event-card-title">{ev.name}</h3>
                <p className="muted small clamp event-card-desc">{ev.description || 'No description provided.'}</p>
                <div className="event-meta-grid">
                  <div className="event-meta-item"><span className="event-meta-label">Date</span><span>{ev.eventDate}{ev.startTime ? ` · ${ev.startTime}` : ''}</span></div>
                  <div className="event-meta-item"><span className="event-meta-label">Location</span><span>{ev.location || 'Location TBD'}</span></div>
                </div>
                <div className="event-tag-row">
                  {ev.termName && <span className="pill pill-purple">{ev.termName}</span>}
                  {(ev.departmentName || ev.programName) && (
                    <span className="pill pill-blue" title={[ev.departmentName, ev.programName].filter(Boolean).join(' · ')}>
                      {ev.programName || ev.departmentName}
                    </span>
                  )}
                  {ev.requireStudentConfirm && <span className="pill pill-blue">Kiosk · ID</span>}
                  {ev.seriesId && Number(ev.seriesDayCount) > 0 && (
                    <span className="pill pill-blue">{ev.seriesName || 'Series'} · {ev.seriesDayCount} day{Number(ev.seriesDayCount) === 1 ? '' : 's'}</span>
                  )}
                </div>
                <div className="event-progress">
                  <div className="event-progress-head">
                    <span className="muted small">Attendance</span>
                    <span className="strong small">{ev.attendanceCount}/{ev.totalStudents} · {rate}%</span>
                  </div>
                  <div className="rate-wrap">
                    <div className="rate-bar"><span style={{ width: `${rate}%` }} /></div>
                  </div>
                </div>
              </div>

              <div className="event-card-actions event-card-actions-v2">
                {isArchived ? (
                  <>
                    <Link className="btn btn-sm btn-primary" to={`/events/${ev.id}`}>Open</Link>
                    <button className="btn btn-sm" onClick={() => openEventPdfExport(ev)}>Export PDF…</button>
                    <button className="btn btn-sm" onClick={() => unarchive(ev)}>Unarchive</button>
                    <button className="btn btn-sm" onClick={() => openEdit(ev)}>Edit</button>
                    <button className="btn btn-sm btn-danger" onClick={() => remove(ev)}>Delete</button>
                  </>
                ) : (
                  <>
                    {phase === 'active' && <Link className="btn btn-sm btn-primary" to={`/events/${ev.id}/scan`}>Start scan</Link>}
                    <Link className={`btn btn-sm ${phase === 'active' ? '' : 'btn-primary'}`} to={`/events/${ev.id}`}>Open</Link>
                    {ev.status === 'active' && <button className="btn btn-sm" onClick={() => quickClose(ev)}>Close</button>}
                    <button className="btn btn-sm" onClick={() => openQuickBlocModal(ev)}>Add bloc</button>
                    <button className="btn btn-sm" onClick={() => openEventPdfExport(ev)}>Export PDF…</button>
                    <button className="btn btn-sm" onClick={() => openEdit(ev)}>Edit</button>
                    {ev.status === 'closed' && <button className="btn btn-sm" onClick={() => archive(ev)} title="Move to the Archived section">Archive</button>}
                    <button className="btn btn-sm btn-danger" onClick={() => remove(ev)}>Delete</button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {editing && (
        <Modal
          wide
          title={editing.id ? 'Edit Event' : 'Add Event'}
          onClose={() => setEditing(null)}
          footer={
            <>
              <button className="btn" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={save} disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </>
          }
        >
          <form className="form event-form" onSubmit={save}>
            <section className="event-form-section">
              <div className="event-form-section-head">
                <h4>Event preset / template</h4>
                <p className="muted small">Reuse common event setups. Save the current form as a preset, or apply one to fill details quickly (date is kept so you can create today’s event fast).</p>
              </div>
              <div className="form grid-form">
                <label className="span-2">
                  <span>Apply preset</span>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <select value={templateSelect} onChange={(e) => {
                      const id = e.target.value;
                      setTemplateSelect(id);
                      const tpl = eventTemplates.find((t) => t.id === id);
                      if (tpl) { applyTemplate(tpl); setTemplateName(tpl.templateName || ''); }
                    }} style={{ minWidth: 220, flex: '1 1 220px' }}>
                      <option value="">— Select a saved preset —</option>
                      {eventTemplates.map((t) => <option key={t.id} value={t.id}>{t.templateName || t.namePattern || 'Preset'}</option>)}
                    </select>
                    <button type="button" className="btn btn-sm" onClick={removeSelectedTemplate} disabled={!templateSelect}>Delete preset</button>
                  </div>
                </label>
                <label>
                  <span>Preset name</span>
                  <input value={templateName} onChange={(e) => setTemplateName(e.target.value)} placeholder="e.g. Weekly Assembly (BSIS)" />
                </label>
                <label>
                  <span>&nbsp;</span>
                  <button type="button" className="btn btn-sm" onClick={persistTemplate}>Save current as preset</button>
                </label>
                <label className="span-2">
                  <span>Default blocs to apply on create (optional)</span>
                  <select
                    multiple
                    value={templateDefaultBlocIds.map(String)}
                    onChange={(e) => setTemplateDefaultBlocIds(Array.from(e.target.selectedOptions).map((o) => o.value))}
                    style={{ minHeight: 90 }}
                  >
                    {templateBlocs.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}{b.memberCount != null ? ` (${b.memberCount})` : ''}</option>
                    ))}
                  </select>
                  <span className="muted small">When creating a new event from this setup, selected blocs will be added to the attendee list after the event is created. Manage blocs in the Blocs section.</span>
                </label>
              </div>
            </section>

            <section className="event-form-section">
              <div className="event-form-section-head">
                <h4>Event details</h4>
                <p className="muted small">Basic information shown to staff and used for attendance records.</p>
              </div>
              <div className="form grid-form">
                <label className="span-2">
                  <span>Event Name <span className="req">*</span></span>
                  <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Morning Assembly" required />
                </label>
                <label className="span-2">
                  <div className="event-label-row">
                    <span>Description</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setForm((f) => ({ ...f, description: generateEventDescription(f) }))}
                      disabled={!String(form.name || '').trim()}
                      title="Generate a description from the event details"
                    >
                      ✨ Generate description
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={form.description}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder="Optional notes or instructions for this event"
                  />
                  <span className="muted small">Tip: enter the event name first, then click Generate to draft a description.</span>
                </label>
                <label className="span-2">
                  <span>Location</span>
                  <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="e.g. Main Hall, Room 101" />
                </label>
              </div>
            </section>

            <section className="event-form-section">
              <div className="event-form-section-head">
                <h4>Schedule & status</h4>
                <p className="muted small">Set when the event happens and whether check-in is open.</p>
              </div>
              <div className="form grid-form">
                <label>
                  <span>Date <span className="req">*</span></span>
                  <input type="date" value={form.eventDate} onChange={(e) => setForm({ ...form, eventDate: e.target.value })} required />
                </label>
                <label>
                  <span>Term</span>
                  <select value={form.termId} onChange={(e) => setForm({ ...form, termId: e.target.value })}>
                    <option value="">— none —</option>
                    {terms.map((t) => (
                      <option key={t.id} value={t.id}>{t.name}{Number(t.isCurrent) === 1 ? ' (current)' : ''}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>Start Time</span>
                  <input type="time" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} />
                </label>
                <label>
                  <span>End Time</span>
                  <input type="time" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} />
                </label>
                <label className="span-2">
                  <span>Check-in Status</span>
                  <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                    <option value="active">Active — check-in open</option>
                    <option value="closed">Closed — check-in closed</option>
                  </select>
                </label>
              </div>
            </section>

            <section className="event-form-section">
              <div className="event-form-section-head">
                <h4>Department / Program scope</h4>
                <p className="muted small">
                  {isAdmin
                    ? 'Assign this event to a department/program so scoped staff only see events relevant to them.'
                    : 'This event is scoped to your assigned department/program.'}
                </p>
              </div>
              <div className="form grid-form">
                <label>
                  <span>Department</span>
                  <select
                    value={form.departmentId || ''}
                    disabled={!isAdmin}
                    onChange={(e) => {
                      const did = e.target.value;
                      const ok = scopePrograms(did).some((p) => String(p.id) === String(form.programId));
                      setForm((f) => ({ ...f, departmentId: did, programId: ok ? f.programId : '' }));
                    }}
                  >
                    <option value="">{isAdmin ? 'All departments (global)' : '—'}</option>
                    {(academic.departments || []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </label>
                <label>
                  <span>Program</span>
                  <select
                    value={form.programId || ''}
                    disabled={!isAdmin || !form.departmentId}
                    onChange={(e) => setForm((f) => ({ ...f, programId: e.target.value }))}
                  >
                    <option value="">{form.departmentId ? 'All programs in department' : 'Select a department first'}</option>
                    {scopePrograms(form.departmentId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              </div>
            </section>

            <section className="event-form-section">
              <div className="event-form-section-head">
                <h4>Attendance options</h4>
                <p className="muted small">Control how scans are verified and confirmed for this event.</p>
              </div>
              <div className="event-form-options">
                <label className={`event-option-card ${form.requireStudentConfirm ? 'is-on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={form.requireStudentConfirm}
                    onChange={(e) => setForm({ ...form, requireStudentConfirm: e.target.checked })}
                  />
                  <span className="event-option-copy">
                    <span className="event-option-title">Require student number confirmation</span>
                    <span className="event-option-desc">Ask for the student number after scanning (anti-sharing / kiosk mode).</span>
                  </span>
                </label>
                <label className={`event-option-card ${form.autoConfirm ? 'is-on' : ''} ${form.requireStudentConfirm ? 'is-disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={form.autoConfirm}
                    disabled={form.requireStudentConfirm}
                    onChange={(e) => setForm({ ...form, autoConfirm: e.target.checked })}
                  />
                  <span className="event-option-copy">
                    <span className="event-option-title">Auto-confirm scans</span>
                    <span className="event-option-desc">
                      Save matched scans immediately without clicking Confirm when staff is monitoring.
                      {form.requireStudentConfirm ? ' Not available when student number confirmation is required.' : ''}
                    </span>
                  </span>
                </label>
              </div>
            </section>

            {formError && <div className="alert alert-error">{formError}</div>}
          </form>
        </Modal>
      )}

      {scopeModal && (
        <Modal
          title="Set event scope"
          onClose={() => !scopeModal.saving && setScopeModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setScopeModal(null)} disabled={scopeModal.saving}>Cancel</button>
              <button className="btn btn-primary" onClick={saveBulkScope} disabled={scopeModal.saving}>
                {scopeModal.saving ? 'Saving…' : `Apply to ${selected.size} event${selected.size === 1 ? '' : 's'}`}
              </button>
            </>
          }
        >
          <form className="form" onSubmit={saveBulkScope}>
            <p className="muted small" style={{ marginTop: 0 }}>
              Assign selected events to a department/program. Scoped staff will only see events in their own assigned scope. Leave blank to make events global (visible to admin and unassigned staff).
            </p>
            <label>
              Department
              <select
                value={scopeModal.departmentId}
                onChange={(e) => {
                  const did = e.target.value;
                  const ok = scopePrograms(did).some((p) => String(p.id) === String(scopeModal.programId));
                  setScopeModal((m) => ({ ...m, departmentId: did, programId: ok ? m.programId : '' }));
                }}
              >
                <option value="">All departments (global)</option>
                {(academic.departments || []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
            <label>
              Program
              <select
                value={scopeModal.programId}
                disabled={!scopeModal.departmentId}
                onChange={(e) => setScopeModal((m) => ({ ...m, programId: e.target.value }))}
              >
                <option value="">{scopeModal.departmentId ? 'All programs in department' : 'Select a department first'}</option>
                {scopePrograms(scopeModal.departmentId).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            {scopeModal.error && <div className="alert alert-error">{scopeModal.error}</div>}
          </form>
        </Modal>
      )}

      {quickBlocModal && (
        <Modal
          title={`Add bloc(s) — ${quickBlocModal.event?.name || 'Event'}`}
          onClose={() => !quickBlocModal.busy && setQuickBlocModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setQuickBlocModal(null)} disabled={quickBlocModal.busy}>Cancel</button>
              <button className="btn btn-primary" onClick={applyQuickBlocs} disabled={quickBlocModal.busy || quickBlocModal.loading || !quickBlocModal.blocIds?.length}>
                {quickBlocModal.busy ? 'Applying…' : `Apply ${quickBlocModal.blocIds?.length || 0} bloc(s)`}
              </button>
            </>
          }
        >
          {quickBlocModal.loading ? (
            <Spinner label="Loading blocs…" size="md" variant="panel" />
          ) : (
            <div className="form">
              <p className="muted small" style={{ marginTop: 0 }}>Select bloc(s) to add their members to this event’s attendee list. This uses the existing “apply blocs” behavior (adds members back onto the roster).</p>
              <label>
                Blocs
                <select
                  multiple
                  value={(quickBlocModal.blocIds || []).map(String)}
                  onChange={(e) => {
                    const ids = Array.from(e.target.selectedOptions).map((o) => o.value);
                    setQuickBlocModal((m) => ({ ...m, blocIds: ids }));
                  }}
                  style={{ minHeight: 140 }}
                >
                  {(quickBlocModal.blocs || []).map((b) => (
                    <option key={b.id} value={b.id}>{b.name}{b.memberCount != null ? ` (${b.memberCount})` : ''}{b.programName ? ` · ${b.programName}` : b.departmentName ? ` · ${b.departmentName}` : ''}</option>
                  ))}
                </select>
              </label>
              {quickBlocModal.blocs?.length === 0 && <div className="muted small">No blocs available. Create blocs in the Blocs section first.</div>}
              {quickBlocModal.error && <div className="alert alert-error">{quickBlocModal.error}</div>}
            </div>
          )}
        </Modal>
      )}

      {pdfExport && (
        <Modal
          wide
          title={`Export attendance PDF — ${pdfExport.event?.name || 'Event'}`}
          onClose={() => !pdfExport.busy && !pdfExport.loading && setPdfExport(null)}
          footer={
            <>
              <button className="btn" onClick={() => setPdfExport(null)} disabled={pdfExport.busy || pdfExport.loading}>Cancel</button>
              <button className="btn btn-primary" onClick={runEventPdfExport} disabled={pdfExport.busy || pdfExport.loading || !pdfExport.options}>
                {pdfExport.loading ? 'Loading…' : pdfExport.busy ? 'Preparing PDF…' : 'Export PDF'}
              </button>
            </>
          }
        >
          {pdfExport.loading ? (
            <div className="card"><Spinner label="Loading event attendance data…" size="lg" variant="panel" /></div>
          ) : pdfExport.error && !pdfExport.options ? (
            <div className="alert alert-error">{pdfExport.error}</div>
          ) : pdfExport.options && (
            <div className="form grid-form">
              <section className="event-form-section span-2">
                <div className="event-form-section-head">
                  <h4>Roster scope & criteria</h4>
                  <p className="muted small">Export a specific list of attendees/students for this event using flexible filters (section, bloc, year level, course/program, status).</p>
                </div>
              </section>

              <label>
                <span>Roster scope</span>
                <select value={pdfExport.options.roster} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, roster: e.target.value } }))}>
                  <option value="attending">Attending/on-list only (recommended)</option>
                  <option value="all">All scoped students (including off-list)</option>
                  <option value="not-attending">Not attending/off-list only</option>
                </select>
              </label>
              <label>
                <span>Bloc</span>
                <select value={pdfExport.options.blocId} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, blocId: e.target.value } }))}>
                  <option value="">All blocs / no bloc filter</option>
                  {pdfExport.blocs.map((b) => <option key={b.id} value={b.id}>{b.name}{b.memberCount != null ? ` (${b.memberCount})` : ''}</option>)}
                </select>
              </label>
              <label>
                <span>Section</span>
                <select value={pdfExport.options.section} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, section: e.target.value } }))}>
                  <option value="">All sections</option>
                  {pdfExport.options.sections.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
              <label>
                <span>Course / Program</span>
                <select value={pdfExport.options.course} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, course: e.target.value } }))}>
                  <option value="">All courses/programs</option>
                  {pdfExport.options.courses.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
              <label>
                <span>Year level</span>
                <select value={pdfExport.options.yearLevel} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, yearLevel: e.target.value } }))}>
                  <option value="">All year levels</option>
                  {pdfExport.options.years.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
              <label className="checkbox" style={{ alignSelf: 'end' }}>
                <input type="checkbox" checked={!!pdfExport.options.includePending} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, includePending: e.target.checked } }))} />
                <span>Include pending (no recorded status yet)</span>
              </label>
              {pdfExport.options.roster === 'all' && (
                <label className="checkbox span-2">
                  <input type="checkbox" checked={!!pdfExport.options.includeNotAttending} onChange={(e) => setPdfExport((s) => ({ ...s, options: { ...s.options, includeNotAttending: e.target.checked } }))} />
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
                    ['early', 'Early'], ['on-time', 'On-time'], ['present', 'Present'], ['late', 'Late'],
                    ['excused', 'Excused'], ['absent', 'Absent'], ['pending', 'Pending'], ['not-attending', 'Not attending'],
                  ].map(([val, label]) => (
                    <label key={val} className="checkbox">
                      <input
                        type="checkbox"
                        checked={pdfExport.options.statuses.has(val)}
                        onChange={(e) => setPdfExport((s) => {
                          const next = new Set(s.options.statuses);
                          if (e.target.checked) next.add(val); else next.delete(val);
                          return { ...s, options: { ...s.options, statuses: next } };
                        })}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </section>

              {pdfExport.error && <div className="alert alert-error span-2" style={{ marginBottom: 0 }}>{pdfExport.error}</div>}
              <div className="alert alert-info span-2" style={{ marginBottom: 0 }}>
                Tip: For exporting a hand-picked set of specific attendees, open the event and use <strong>Export PDF…</strong> in Event Detail with <strong>Selected attendees</strong>.
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
