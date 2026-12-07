import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

const BRAND = 'AttendX';
const PRIMARY = [37, 99, 235];
const MUTED = [100, 116, 139];

function classificationLabel(cls) {
  if (!cls) return 'Pending';
  return cls.charAt(0).toUpperCase() + cls.slice(1);
}

function fmtTime(sqliteUtc) {
  if (!sqliteUtc) return '—';
  try {
    return new Date(String(sqliteUtc).replace(' ', 'T') + 'Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
}

function header(doc, title, subtitle) {
  const width = doc.internal.pageSize.getWidth();
  doc.setFillColor(...PRIMARY);
  doc.rect(0, 0, width, 22, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text(BRAND, 14, 14);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text('Attendance Report', width - 14, 14, { align: 'right' });

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text(title, 14, 34);

  let y = 40;
  if (subtitle) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...MUTED);
    const lines = doc.splitTextToSize(subtitle, width - 28);
    doc.text(lines, 14, y);
    y += lines.length * 5;
  }
  return y + 2;
}

function footer(doc, { preparedBy } = {}) {
  const width = doc.internal.pageSize.getWidth();
  const height = doc.internal.pageSize.getHeight();
  const pages = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pages; i += 1) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    const left = preparedBy ? `Prepared by: ${preparedBy}  ·  Generated ${new Date().toLocaleString()}` : `Generated ${new Date().toLocaleString()}`;
    const leftLines = doc.splitTextToSize(left, width - 60);
    doc.text(leftLines, 14, height - 10);
    doc.text(`Page ${i} of ${pages}`, width - 14, height - 8, { align: 'right' });
  }
}

function defaultComprehensiveSections() {
  return {
    reportInfo: true,
    aiDisclosure: true,
    aiInsights: true,
    summaryMetrics: true,
    visuals: true,
    studentDetails: true,
    trendsTable: false,
    atRiskTable: false,
    complianceTable: false,
  };
}

function ensureSpace(doc, y, needed = 20) {
  const height = doc.internal.pageSize.getHeight();
  if (y + needed > height - 18) {
    doc.addPage();
    return 18;
  }
  return y;
}

function sectionTitle(doc, y, text) {
  y = ensureSpace(doc, y, 12);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text(text, 14, y);
  return y + 5;
}

function writeParagraph(doc, y, text, opts = {}) {
  const width = doc.internal.pageSize.getWidth();
  const fontSize = opts.fontSize || 9;
  const color = opts.color || [51, 65, 85];
  doc.setFont('helvetica', opts.bold ? 'bold' : 'normal');
  doc.setFontSize(fontSize);
  doc.setTextColor(...color);
  const lines = doc.splitTextToSize(text || '', width - 28);
  const lineHeight = fontSize * 0.45 + 1.2;
  for (const line of lines) {
    y = ensureSpace(doc, y, lineHeight + 2);
    doc.text(line, 14, y);
    y += lineHeight;
  }
  return y + 1;
}

function computeEventPdfSummary(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const totalStudents = list.length;
  let early = 0, onTime = 0, late = 0, present = 0, excused = 0, absent = 0, notAttending = 0, pending = 0;
  for (const r of list) {
    if (r?.attending === false) { notAttending += 1; continue; }
    const cls = r?.classification;
    if (cls === 'early') early += 1;
    else if (cls === 'on-time') onTime += 1;
    else if (cls === 'late') late += 1;
    else if (cls === 'present') present += 1;
    else if (cls === 'excused') excused += 1;
    else if (cls === 'absent') absent += 1;
    else pending += 1;
  }
  const attended = early + onTime + late + present;
  const rate = totalStudents ? Math.round((attended / totalStudents) * 100) : 0;
  return { attended, totalStudents, rate, early, onTime, late, present, excused, absent, notAttending, pending };
}

export function exportEventPdf(event, rows, summaryOrOptions = null, optionsArg = null) {
  const options = (summaryOrOptions && !Array.isArray(summaryOrOptions) && !('attended' in summaryOrOptions) && !('totalStudents' in summaryOrOptions))
    ? summaryOrOptions
    : (optionsArg || {});
  const providedSummary = (summaryOrOptions && typeof summaryOrOptions === 'object' && ('attended' in summaryOrOptions || 'totalStudents' in summaryOrOptions))
    ? summaryOrOptions
    : null;

  const list = Array.isArray(rows) ? rows : [];
  const summary = providedSummary || computeEventPdfSummary(list);
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const metaParts = [
    event?.eventDate,
    event?.startTime ? `${event.startTime}${event.endTime ? `–${event.endTime}` : ''}` : null,
    event?.location,
  ].filter(Boolean);
  if (options.scopeLabel) metaParts.push(options.scopeLabel);
  const meta = metaParts.join('  ·  ');
  let y = header(doc, event?.name || 'Event Attendance', meta || null);

  if (options.criteriaLabel) {
    y = writeParagraph(doc, y, `Export criteria: ${options.criteriaLabel}`, { fontSize: 9, color: MUTED });
  }

  if (summary) {
    const stats = [
      ['Students', `${summary.totalStudents}`],
      ['Attended', `${summary.attended}`],
      ['Rate', `${summary.rate}%`],
      ['Early', summary.early ?? 0],
      ['On-time', summary.onTime ?? 0],
      ['Late', summary.late ?? 0],
      ['Excused', summary.excused ?? 0],
      ['Absent', summary.absent ?? 0],
    ];
    if ((summary.notAttending || 0) > 0) stats.push(['Not attending', summary.notAttending]);
    if ((summary.pending || 0) > 0) stats.push(['Pending', summary.pending]);
    autoTable(doc, {
      startY: y,
      body: [stats.map(([k, v]) => `${k}: ${v}`)],
      theme: 'plain',
      styles: { fontSize: 9, textColor: [51, 65, 85], cellPadding: 1 },
      columnStyles: Object.fromEntries(stats.map((_, i) => [i, { halign: 'left' }])),
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 4;
  }

  const includeSection = options.includeSection ?? list.some((r) => String(r?.section || '').trim());
  const includeYear = options.includeYearLevel ?? list.some((r) => String(r?.yearLevel || '').trim());
  const head = ['Student No', 'Name', 'Course'];
  if (includeSection) head.push('Section');
  if (includeYear) head.push('Year');
  head.push('Status', 'Method', 'Time In', 'Time Out');

  autoTable(doc, {
    startY: y,
    head: [head],
    body: list.map((r) => {
      const row = [
        r.studentNo || '—',
        `${r.lastName || ''}, ${r.firstName || ''}`.replace(/^,\s*/, '') || '—',
        r.course || '—',
      ];
      if (includeSection) row.push(r.section || '—');
      if (includeYear) row.push(r.yearLevel || '—');
      row.push(
        r.attending === false ? 'Not attending' : classificationLabel(r.classification),
        r.method || '—',
        fmtTime(r.checkedInAt),
        fmtTime(r.checkedOutAt),
      );
      return row;
    }),
    theme: 'grid',
    headStyles: { fillColor: PRIMARY, fontSize: 8.5 },
    styles: { fontSize: 7.8, cellPadding: 1.4 },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    margin: { left: 10, right: 10 },
  });

  footer(doc);
  const safe = String(event?.name || 'event').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  const suffix = options.fileSuffix ? `-${String(options.fileSuffix).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}` : '';
  doc.save(options.fileName || `attendance-${safe}-${event?.eventDate || 'export'}${suffix}.pdf`);
}

export function exportAtRiskPdf(students, threshold, totalEvents) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  let y = header(
    doc,
    'At-Risk Students',
    `Below ${threshold}% attendance  ·  ${students.length} student${students.length === 1 ? '' : 's'}  ·  ${totalEvents} event${totalEvents === 1 ? '' : 's'}`
  );

  autoTable(doc, {
    startY: y,
    head: [['Student No', 'Name', 'Course', 'Year', 'Attended', 'Absent', 'Excused', 'Rate']],
    body: students.map((s) => [
      s.studentNo,
      `${s.lastName}, ${s.firstName}`,
      s.course || '—',
      s.yearLevel || '—',
      s.attended,
      s.absent,
      s.excused,
      `${s.rate}%`,
    ]),
    theme: 'grid',
    headStyles: { fillColor: [220, 38, 38], fontSize: 8 },
    styles: { fontSize: 8, cellPadding: 1.4, halign: 'center' },
    columnStyles: {
      0: { halign: 'left' },
      1: { halign: 'left' },
      2: { halign: 'left' },
      3: { halign: 'left' },
    },
    alternateRowStyles: { fillColor: [254, 242, 242] },
    margin: { left: 14, right: 14 },
  });

  footer(doc);
  doc.save('at-risk-students.pdf');
}

export function exportSummaryPdf(students, totalEvents) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  let y = header(doc, 'Student Attendance Summary', `${totalEvents} event${totalEvents === 1 ? '' : 's'} total`);

  autoTable(doc, {
    startY: y,
    head: [['Student No', 'Name', 'Course', 'Early', 'On-time', 'Late', 'Excused', 'Absent', 'Rate']],
    body: students.map((s) => [
      s.studentNo,
      `${s.lastName}, ${s.firstName}`,
      s.course || '—',
      s.early,
      s.onTime,
      s.late,
      s.excused,
      s.absent,
      `${s.rate}%`,
    ]),
    theme: 'grid',
    headStyles: { fillColor: PRIMARY, fontSize: 8 },
    styles: { fontSize: 8, cellPadding: 1.4, halign: 'center' },
    columnStyles: {
      0: { halign: 'left' },
      1: { halign: 'left' },
      2: { halign: 'left' },
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    margin: { left: 14, right: 14 },
  });

  footer(doc);
  doc.save('student-attendance-summary.pdf');
}

export function exportComprehensiveReportPdf({
  overview,
  insights,
  trends,
  atRisk,
  compliance,
  filters = {},
  preparedBy = '—',
  viewLabel = 'Reports',
  visuals = null,
  sections = null,
  students: studentsOverride = null,
  fileName = null,
}) {
  const sec = { ...defaultComprehensiveSections(), ...(sections || {}) };
  const students = Array.isArray(studentsOverride)
    ? studentsOverride
    : (Array.isArray(overview?.students) ? overview.students : []);
  const totalEvents = Number(overview?.totalEvents ?? trends?.summary?.events ?? atRisk?.totalEvents ?? compliance?.totalEvents ?? 0);
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });

  const contextParts = [
    filters.termName ? `Term: ${filters.termName}` : null,
    filters.programName ? `Program: ${filters.programName}` : null,
    filters.course ? `Course: ${filters.course}` : null,
    filters.search ? `Search: ${filters.search}` : null,
    filters.from || filters.to ? `Date range: ${filters.from || '—'} to ${filters.to || '—'}` : 'Date range: All time',
    filters.granularity ? `Trend granularity: ${filters.granularity}` : null,
    filters.sortLabel ? `Sort: ${filters.sortLabel}` : null,
    viewLabel ? `View/context: ${viewLabel}` : null,
  ].filter(Boolean);

  let y = header(doc, 'Attendance Report (PDF)', contextParts.join('  ·  ') || 'Filtered attendance report');

  if (sec.reportInfo) {
    y = sectionTitle(doc, y, 'Report Information');
    const infoRows = [
      ['Prepared by', preparedBy || '—'],
      ['Generated on', new Date().toLocaleString()],
      ['Report coverage', `${students.length} student${students.length === 1 ? '' : 's'} · ${totalEvents} event${totalEvents === 1 ? '' : 's'}`],
    ];
    if (insights) infoRows.push(['AI confidence', `${insights.confidence?.level || '—'} (${insights.confidence?.score ?? '—'}/100)`]);
    const applied = contextParts.filter((p) => !String(p).startsWith('View/context:')).join(' · ');
    if (applied) infoRows.push(['Filters applied', applied]);
    autoTable(doc, {
      startY: y,
      theme: 'plain',
      styles: { fontSize: 9, cellPadding: 1.2, textColor: [51, 65, 85] },
      columnStyles: { 0: { fontStyle: 'bold', cellWidth: 38 }, 1: { cellWidth: 140 } },
      body: infoRows,
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 4;
  }

  if (sec.aiDisclosure) {
    y = sectionTitle(doc, y, 'AI Disclosure');
    y = writeParagraph(
      doc,
      y,
      'AI Disclosure: This report is monitored by AI. AI-assisted attendance insights are used to summarize available attendance, trend, risk, and compliance data, highlight patterns, and recommend possible actions for teachers. These AI-generated insights are advisory and should be reviewed alongside professional judgment, school policies, and the actual student context before making formal decisions.',
      { fontSize: 9, color: [30, 41, 59] }
    );
  }

  if (sec.aiInsights && insights) {
    y = sectionTitle(doc, y, 'Executive Summary & AI Insights');
    y = writeParagraph(doc, y, insights.headline || 'Attendance insights summary', { bold: true, fontSize: 10, color: [15, 23, 42] });
    y = writeParagraph(doc, y, insights.summary || '', { fontSize: 9 });
    if (insights.confidence?.reasons?.length) {
      y = writeParagraph(doc, y, `Confidence notes: ${insights.confidence.reasons.join(' ')}`, { fontSize: 8.5, color: MUTED });
    }

    if (insights.findings?.length) {
      y = sectionTitle(doc, y, 'Key Findings');
      autoTable(doc, {
        startY: y,
        head: [['Finding', 'Details']],
        body: insights.findings.map((f) => [f.title || '—', f.detail || '—']),
        theme: 'grid',
        headStyles: { fillColor: PRIMARY, fontSize: 8.5 },
        styles: { fontSize: 8.2, cellPadding: 2, valign: 'top' },
        columnStyles: { 0: { cellWidth: 55, fontStyle: 'bold' }, 1: { cellWidth: 123 } },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    }

    if (insights.actions?.length) {
      y = sectionTitle(doc, y, 'Recommended Decisions & Actions');
      autoTable(doc, {
        startY: y,
        head: [['Priority', 'Action', 'Rationale']],
        body: insights.actions.map((a) => [a.priority || '—', `${a.title || ''}\n${a.detail || ''}`.trim(), a.why || '—']),
        theme: 'grid',
        headStyles: { fillColor: [30, 64, 175], fontSize: 8.5 },
        styles: { fontSize: 8.1, cellPadding: 2, valign: 'top' },
        columnStyles: { 0: { cellWidth: 20, fontStyle: 'bold' }, 1: { cellWidth: 95 }, 2: { cellWidth: 63 } },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    }

    if (insights.priorityStudents?.length) {
      y = sectionTitle(doc, y, 'Priority Students for Follow-up');
      autoTable(doc, {
        startY: y,
        head: [['Student', 'Course', 'Rate', 'Risk', 'Notes']],
        body: insights.priorityStudents.map((s) => [
          `${s.name || '—'}${s.studentNo ? ` (${s.studentNo})` : ''}`,
          s.course || '—',
          `${s.rate ?? 0}%`,
          typeof s.risk === 'number' ? `${s.risk}% ${s.riskLevel || ''}`.trim() : '—',
          [s.drivers?.length ? `Drivers: ${s.drivers.join(', ')}` : '', `Absent: ${s.absent ?? 0}`, `Late: ${s.late ?? 0}`].filter(Boolean).join(' · '),
        ]),
        theme: 'grid',
        headStyles: { fillColor: [180, 83, 9], fontSize: 8.5 },
        styles: { fontSize: 8.1, cellPadding: 2, valign: 'top' },
        columnStyles: { 0: { cellWidth: 50 }, 1: { cellWidth: 28 }, 2: { cellWidth: 16, halign: 'center' }, 3: { cellWidth: 24, halign: 'center' }, 4: { cellWidth: 60 } },
        alternateRowStyles: { fillColor: [255, 251, 235] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    }

    if (insights.groups?.length) {
      y = sectionTitle(doc, y, 'Group / Course Highlights');
      autoTable(doc, {
        startY: y,
        head: [['Group/Course', 'Students', 'Avg Rate', 'Below 80%']],
        body: insights.groups.map((g) => [g.course || '—', g.count ?? 0, `${g.avgRate ?? 0}%`, g.below80 ?? 0]),
        theme: 'grid',
        headStyles: { fillColor: [71, 85, 105], fontSize: 8.5 },
        styles: { fontSize: 8.2, cellPadding: 2, halign: 'center' },
        columnStyles: { 0: { halign: 'left', cellWidth: 80 } },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    }
  }

  const trendSummary = trends?.summary;
  const atRiskSummary = atRisk || null;
  const complianceSummary = compliance || null;

  if (sec.summaryMetrics) {
    y = sectionTitle(doc, y, 'Attendance Summary Metrics');
    const metricRows = [];
    if (overview || students.length || totalEvents) {
      metricRows.push(['Students (in scope)', overview?.students?.length ?? students.length ?? 0]);
      metricRows.push(['Events (in range)', totalEvents]);
    }
    if (insights) {
      metricRows.push(['Average attendance rate', `${insights.metrics?.avgRate ?? 0}%`]);
      metricRows.push(['Perfect attendance', insights.metrics?.perfect ?? 0]);
      metricRows.push(['Below 80% attendance', insights.metrics?.below80 ?? 0]);
    }
    if (trendSummary) {
      metricRows.push(['Trend periods/events analyzed', trends.points?.length || 0]);
      metricRows.push(['Trend attendance rate', `${trendSummary.rate ?? 0}%`]);
      metricRows.push(['Trend present / absent / excused', `${trendSummary.present ?? 0} / ${trendSummary.absent ?? 0} / ${trendSummary.excused ?? 0}`]);
    }
    if (atRiskSummary) {
      metricRows.push(['At-risk threshold', `${atRiskSummary.threshold ?? '—'}%`]);
      metricRows.push(['At-risk students', atRiskSummary.students?.length ?? 0]);
    }
    if (complianceSummary) {
      if (complianceSummary.minimum != null) metricRows.push(['Compliance minimum', `${complianceSummary.minimum}%`]);
      if (complianceSummary.below != null) metricRows.push(['Non-compliant students', complianceSummary.below]);
      if (complianceSummary.totalStudents != null) metricRows.push(['Students evaluated (compliance)', complianceSummary.totalStudents]);
    }
    if (metricRows.length) {
      autoTable(doc, {
        startY: y,
        theme: 'grid',
        head: [['Metric', 'Value']],
        body: metricRows,
        headStyles: { fillColor: PRIMARY, fontSize: 8.5 },
        styles: { fontSize: 8.3, cellPadding: 2 },
        columnStyles: { 0: { cellWidth: 90, fontStyle: 'bold' }, 1: { cellWidth: 88 } },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    } else {
      y = writeParagraph(doc, y, 'No summary metrics available for the selected filters/sections.', { fontSize: 9, color: MUTED });
    }
  }

  if (sec.visuals && visuals && (visuals.status || visuals.distribution || visuals.trend)) {
    y = sectionTitle(doc, y, 'Visual Overview');
    const pageWidth = doc.internal.pageSize.getWidth();
    const left = 14;
    const right = 14;
    const usable = pageWidth - left - right;
    const gap = 6;
    const halfW = (usable - gap) / 2;

    const addChart = (img, title, x, w, maxH = 60) => {
      if (!img?.dataUrl) return 0;
      const aspect = (img.height || 1) / (img.width || 1);
      let drawW = w;
      let drawH = drawW * aspect;
      if (drawH > maxH) {
        drawH = maxH;
        drawW = drawH / aspect;
      }
      y = ensureSpace(doc, y, drawH + 10);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(51, 65, 85);
      doc.text(title, x, y);
      y += 2.5;
      try {
        doc.addImage(img.dataUrl, 'PNG', x, y, drawW, drawH, undefined, 'FAST');
      } catch {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(...MUTED);
        doc.text('Chart could not be rendered.', x, y + 4);
      }
      return drawH + 6;
    };

    const startY = y;
    if (visuals.status) addChart(visuals.status, 'Attendance status breakdown', left, halfW, 55);
    const afterLeftY = y;
    y = startY;
    if (visuals.distribution) addChart(visuals.distribution, 'Attendance rate distribution', left + halfW + gap, halfW, 55);
    y = Math.max(afterLeftY, y) + 2;

    if (visuals.trend) {
      addChart(visuals.trend, `Attendance rate trend${filters.granularity ? ` (${filters.granularity})` : ''}`, left, usable, 55);
      y += 2;
    } else {
      y += 1;
    }
  }

  if (sec.trendsTable && trends?.points?.length) {
    y = sectionTitle(doc, y, 'Trends Detail');
    autoTable(doc, {
      startY: y,
      head: [['Period', 'Events', 'Present', 'Early', 'On-time', 'Late', 'Excused', 'Absent', 'Rate']],
      body: trends.points.map((p) => [p.label, p.events, p.present, p.early, p.onTime, p.late, p.excused, p.absent, `${p.rate}%`]),
      theme: 'grid',
      headStyles: { fillColor: [37, 99, 235], fontSize: 8 },
      styles: { fontSize: 7.8, cellPadding: 1.5, halign: 'center' },
      columnStyles: { 0: { halign: 'left', cellWidth: 36 } },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: 14, right: 14 },
    });
    y = doc.lastAutoTable.finalY + 4;
  }

  if (sec.atRiskTable) {
    y = sectionTitle(doc, y, 'At-Risk Students');
    const rows = atRisk?.students || [];
    if (rows.length) {
      autoTable(doc, {
        startY: y,
        head: [['Student No', 'Name', 'Course', 'Year', 'Attended', 'Absent', 'Excused', 'Rate']],
        body: rows.map((s) => [s.studentNo, `${s.lastName || ''}, ${s.firstName || ''}`.replace(/^,\s*/, ''), s.course || '—', s.yearLevel || '—', s.attended, s.absent, s.excused, `${s.rate}%`]),
        theme: 'grid',
        headStyles: { fillColor: [220, 38, 38], fontSize: 8 },
        styles: { fontSize: 8, cellPadding: 1.4, halign: 'center' },
        columnStyles: { 0: { halign: 'left' }, 1: { halign: 'left' }, 2: { halign: 'left' }, 3: { halign: 'left' } },
        alternateRowStyles: { fillColor: [254, 242, 242] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    } else {
      y = writeParagraph(doc, y, 'No at-risk students for the selected filters.', { fontSize: 9, color: MUTED });
    }
  }

  if (sec.complianceTable) {
    y = sectionTitle(doc, y, 'Compliance (Below Minimum)');
    const rows = compliance?.students || [];
    if (rows.length) {
      autoTable(doc, {
        startY: y,
        head: [['Student No', 'Name', 'Course', 'Year', 'Attended', 'Absent', 'Excused', 'Rate', 'Needed']],
        body: rows.map((s) => [s.studentNo, `${s.lastName || ''}, ${s.firstName || ''}`.replace(/^,\s*/, ''), s.course || '—', s.yearLevel || '—', s.attended, s.absent, s.excused, `${s.rate}%`, s.needed ?? '—']),
        theme: 'grid',
        headStyles: { fillColor: [124, 58, 237], fontSize: 8 },
        styles: { fontSize: 8, cellPadding: 1.4, halign: 'center' },
        columnStyles: { 0: { halign: 'left' }, 1: { halign: 'left' }, 2: { halign: 'left' }, 3: { halign: 'left' } },
        alternateRowStyles: { fillColor: [245, 243, 255] },
        margin: { left: 14, right: 14 },
      });
      y = doc.lastAutoTable.finalY + 4;
    } else if (compliance?.eligible === false) {
      y = writeParagraph(doc, y, 'No events in the selected range for compliance evaluation.', { fontSize: 9, color: MUTED });
    } else {
      y = writeParagraph(doc, y, 'All students meet the minimum attendance requirement for the selected filters.', { fontSize: 9, color: MUTED });
    }
  }

  if (sec.studentDetails) {
    y = sectionTitle(doc, y, 'Student Attendance Details');
    if (students.length) {
      autoTable(doc, {
        startY: y,
        head: [['Student No', 'Name', 'Course', 'Early', 'On-time', 'Late', 'Excused', 'Absent', 'Attended/Expected', 'Rate']],
        body: students.map((s) => [
          s.studentNo || '—',
          `${s.lastName || ''}, ${s.firstName || ''}`.replace(/^,\s*/, '') || '—',
          s.course || '—',
          s.early ?? 0,
          s.onTime ?? 0,
          s.late ?? 0,
          s.excused ?? 0,
          s.absent ?? 0,
          `${s.attended ?? 0}/${s.expected ?? 0}`,
          `${s.rate ?? 0}%`,
        ]),
        theme: 'grid',
        headStyles: { fillColor: [15, 23, 42], fontSize: 7.6 },
        styles: { fontSize: 7.4, cellPadding: 1.4, halign: 'center' },
        columnStyles: {
          0: { halign: 'left', cellWidth: 22 },
          1: { halign: 'left', cellWidth: 38 },
          2: { halign: 'left', cellWidth: 24 },
          8: { cellWidth: 24 },
          9: { cellWidth: 14 },
        },
        alternateRowStyles: { fillColor: [248, 250, 252] },
        margin: { left: 10, right: 10 },
      });
      y = doc.lastAutoTable.finalY + 8;
    } else {
      y = writeParagraph(doc, y, 'No student detail rows available for the selected filters.', { fontSize: 9, color: MUTED });
    }
  }

  y = ensureSpace(doc, y, 30);
  doc.setDrawColor(203, 213, 225);
  doc.line(14, y, 90, y);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  doc.text(`Prepared by: ${preparedBy || '—'}`, 14, y + 6);
  doc.setFontSize(8);
  doc.setTextColor(...MUTED);
  doc.text('Signature / Date: ____________________________', 14, y + 12);

  footer(doc, { preparedBy });
  const datePart = new Date().toISOString().slice(0, 10);
  doc.save(fileName || `attendance-report-${datePart}.pdf`);
}

// Interventions-only summary report. Pure intervention data (no attendance
// risk noise), ready to download and send to a supervisor for review.
export function exportInterventionsPdf(report, options = {}) {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const width = doc.internal.pageSize.getWidth();
  const { preparedBy = '', fileName = null } = options;
  const s = report?.summary || {};
  const interventions = report?.interventions || [];
  const filters = report?.filters || {};

  const filterBits = [];
  if (filters.from || filters.to) filterBits.push(`dates ${filters.from || '…'} → ${filters.to || '…'}`);
  if (filters.createdBy) filterBits.push('recorded by selected staff');
  if (filters.causeCategory) filterBits.push(`cause: ${filters.causeCategory}`);
  if (filters.search) filterBits.push(`search: ${filters.search}`);
  if (filters.source === 'attendance-adjustment') filterBits.push('attendance adjustments only');
  if (filters.source === 'recorded') filterBits.push('recorded proof only');

  let y = header(
    doc,
    'Interventions-Only Summary Report',
    `${interventions.length} intervention${interventions.length === 1 ? '' : 's'}`
      + `  ·  ${s.distinctStudents || 0} student${(s.distinctStudents || 0) === 1 ? '' : 's'}`
      + `  ·  ${s.distinctStaff || 0} staff`
      + (filterBits.length ? `  ·  ${filterBits.join('  ·  ')}` : '')
  );

  // Summary block
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('Summary', 14, y + 2);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  const summaryLines = [
    `Total interventions: ${s.totalInterventions || 0}   ·   Distinct students: ${s.distinctStudents || 0}   ·   Distinct staff: ${s.distinctStaff || 0}`,
    `Intervention date range: ${s.dateFrom || '—'} → ${s.dateTo || '—'}`,
    `Recorded proof: ${s.bySource?.recorded || 0}   ·   Attendance adjustments (e.g. Passed after intervention): ${s.bySource?.['attendance-adjustment'] || 0}`,
    `Follow-up due: ${s.followUpDue || 0}   ·   Follow-up pending: ${s.followUpPending || 0}   ·   Review pending: ${s.byReviewStatus?.pending || 0}   ·   Approved: ${s.byReviewStatus?.approved || 0}`,
    `By outcome: ${Object.entries(s.byOutcome || {}).map(([k, v]) => `${(report?.outcomeLabels || {})[k] || k}: ${v}`).join('; ') || '—'}`,
  ];
  const causes = Object.entries(s.byCauseCategory || {}).map(([k, v]) => `${k}: ${v}`);
  if (causes.length) summaryLines.push(`By cause: ${causes.join('; ')}`);
  y += 6;
  for (const line of summaryLines) {
    const wrapped = doc.splitTextToSize(line, width - 28);
    doc.text(wrapped, 14, y);
    y += wrapped.length * 4.4 + 1.2;
  }
  y += 3;

  if (interventions.length) {
    const outcomeLabels = report?.outcomeLabels || {};
    const reviewLabels = report?.reviewStatusLabels || {};
    autoTable(doc, {
      startY: y,
      head: [['Date', 'Student', 'Source', 'Cause', 'Action taken / remark', 'Outcome / follow-up', 'Review', 'Recorded by']],
      body: interventions.map((i) => [
        i.interventionDate || '—',
        `${i.studentNo ? `${i.studentNo} ` : ''}${i.name || `${i.lastName || ''}, ${i.firstName || ''}`.replace(/^,\s*/, '').trim()}`,
        i.source === 'attendance-adjustment' ? 'Attendance adjustment' : 'Recorded proof',
        i.causeCategory || 'Unspecified',
        [i.actionTaken, i.causeDetails ? `Cause: ${i.causeDetails}` : null, i.flaggedTriggers ? `Flagged: ${i.flaggedTriggers}` : null].filter(Boolean).join('\n'),
        [
          outcomeLabels[i.outcome || 'pending'] || i.outcome || 'Pending',
          i.followUpDate ? `Follow-up: ${i.followUpDate}${i.followUpDone ? ' (done)' : ''}` : null,
          i.followUpNotes ? `Notes: ${i.followUpNotes}` : null,
        ].filter(Boolean).join('\n'),
        [
          reviewLabels[i.reviewStatus || 'not_requested'] || i.reviewStatus || 'Not requested',
          i.reviewedByName ? `Reviewed by: ${i.reviewedByName}` : null,
          i.reviewedAt ? `Date: ${String(i.reviewedAt).replace('T', ' ').slice(0, 16)}` : null,
          i.reviewerComments ? `Comments: ${i.reviewerComments}` : null,
        ].filter(Boolean).join('\n'),
        i.createdByName || 'Staff',
      ]),
      theme: 'grid',
      headStyles: { fillColor: PRIMARY, fontSize: 8 },
      styles: { fontSize: 7.5, cellPadding: 1.4, valign: 'top', overflow: 'linebreak' },
      columnStyles: {
        0: { cellWidth: 20 },
        1: { cellWidth: 34 },
        2: { cellWidth: 22 },
        3: { cellWidth: 26 },
        4: { cellWidth: 55 },
        5: { cellWidth: 'auto' },
        6: { cellWidth: 'auto' },
        7: { cellWidth: 28 },
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      margin: { left: 14, right: 14 },
      didDrawPage: () => {},
    });
  } else {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...MUTED);
    doc.text('No interventions recorded for the selected filters.', 14, y + 4);
  }

  // Supervisor review / signature block
  let sigY = (doc.lastAutoTable?.finalY ?? y) + 12;
  const pageHeight = doc.internal.pageSize.getHeight();
  if (sigY + 55 > pageHeight - 14) { doc.addPage(); sigY = 20; }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('Supervisor Review & Approval', 14, sigY);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  const reviewedCount = interventions.filter((i) => i.reviewStatus === 'approved').length;
  const changesCount = interventions.filter((i) => i.reviewStatus === 'changes_requested').length;
  doc.text(`Recorded in-system reviews: ${reviewedCount} approved · ${changesCount} changes requested · ${(s.byReviewStatus?.pending || 0)} pending`, 14, sigY + 6);

  const lineW = (width - 32) / 2 - 4;
  let ry = sigY + 14;
  const sigLine = (label, x, yPos) => {
    doc.setDrawColor(100, 116, 139);
    doc.line(x, yPos, x + lineW, yPos);
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text(label, x, yPos + 4);
  };
  sigLine(`Prepared by${preparedBy ? `: ${preparedBy}` : ''}`, 14, ry); sigLine('Date', 14 + lineW + 4, ry); ry += 12;
  sigLine('Reviewed / Approved by (supervisor)', 14, ry); sigLine('Date', 14 + lineW + 4, ry); ry += 12;
  // approval checkboxes
  doc.setFontSize(9);
  doc.setTextColor(51, 65, 85);
  doc.text('Approval:   [ ] Approved      [ ] Changes requested      [ ] Noted', 14, ry); ry += 8;
  sigLine('Reviewer comments', 14, ry); sigLine('Signature', 14 + lineW + 4, ry);

  footer(doc, { preparedBy });
  const datePart = new Date().toISOString().slice(0, 10);
  doc.save(fileName || `interventions-report-${datePart}.pdf`);
}
