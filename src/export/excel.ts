import { mkdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import ExcelJS from 'exceljs';
import type { BotConfig } from '../config/load.ts';
import { applicationStats, listApplications } from '../db/applications.ts';
import type { Db } from '../db/db.ts';

const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B64BE' } };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const link = (url: string | null) => (url ? { text: 'Open', hyperlink: url } : '');

function styleSheet(ws: ExcelJS.Worksheet): void {
  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = HEADER_FILL;
  header.alignment = { vertical: 'middle' };
  header.height = 20;
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (ws.rowCount > 1) {
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
  }
  ws.eachRow((row, n) => {
    if (n === 1) return;
    row.eachCell((cell) => {
      const v = cell.value;
      if (v && typeof v === 'object' && 'hyperlink' in v) cell.font = { color: { argb: 'FF1B64BE' }, underline: true };
    });
  });
}

/**
 * Writes the application tracker workbook:
 *  - Applications: every job applied to (bot or by hand), with status and links
 *  - Pipeline: counts per status and interview rates
 *  - All jobs: everything discovered and ranked, for filtering in Excel
 */
export async function writeApplicationsWorkbook(db: Db, config: BotConfig, path: string): Promise<string> {
  const profileId = config.profile.id;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'auto-apply-bot';
  wb.created = new Date();

  // ---- Applications
  const apps = wb.addWorksheet('Applications');
  apps.columns = [
    { header: 'Applied', key: 'applied', width: 12, style: { numFmt: 'yyyy-mm-dd' } },
    { header: 'Company', key: 'company', width: 26 },
    { header: 'Job title', key: 'title', width: 44 },
    { header: 'Location', key: 'location', width: 30 },
    { header: 'Fit score', key: 'score', width: 9 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Last update', key: 'updated', width: 12, style: { numFmt: 'yyyy-mm-dd' } },
    { header: 'How', key: 'method', width: 9 },
    { header: 'Source', key: 'source', width: 13 },
    { header: 'Apply link', key: 'apply', width: 10 },
    { header: 'Resume', key: 'resume', width: 48 },
    { header: 'Notes', key: 'notes', width: 40 },
  ];
  for (const a of listApplications(db, profileId)) {
    apps.addRow({
      applied: new Date(a.appliedAt),
      company: a.company,
      title: a.title,
      location: a.location,
      score: a.score,
      status: cap(a.status),
      updated: new Date(a.statusUpdatedAt),
      method: a.method === 'bot' ? 'Bot' : 'Manual',
      source: a.source,
      apply: link(a.applyUrl ?? a.listingUrl),
      resume: a.resumePath ? basename(a.resumePath) : '',
      notes: a.notes ?? '',
    });
  }
  styleSheet(apps);

  // ---- Pipeline
  const stats = applicationStats(db, profileId);
  const pipe = wb.addWorksheet('Pipeline');
  pipe.columns = [
    { header: 'Measure', key: 'k', width: 28 },
    { header: 'Value', key: 'v', width: 14 },
  ];
  pipe.addRow({ k: 'Applications', v: stats.total });
  for (const [status, n] of Object.entries(stats.byStatus)) pipe.addRow({ k: `Status: ${cap(status)}`, v: n });
  pipe.addRow({ k: 'Reached interview', v: stats.interviews });
  pipe.addRow({ k: 'Interview rate', v: stats.total ? stats.interviews / stats.total : 0 }).getCell('v').numFmt = '0%';
  pipe.addRow({});
  pipe.addRow({ k: 'Interview rate by source', v: '' }).font = { bold: true };
  for (const r of stats.bySource) pipe.addRow({ k: `  ${r.key} (${r.interviews}/${r.applied})`, v: r.rate }).getCell('v').numFmt = '0%';
  pipe.addRow({ k: 'Interview rate by fit score', v: '' }).font = { bold: true };
  for (const r of stats.byScoreBand) pipe.addRow({ k: `  ${r.key} (${r.interviews}/${r.applied})`, v: r.rate }).getCell('v').numFmt = '0%';
  styleSheet(pipe);

  // ---- All jobs
  const all = wb.addWorksheet('All jobs');
  all.columns = [
    { header: 'Id', key: 'id', width: 6 },
    { header: 'Company', key: 'company', width: 26 },
    { header: 'Job title', key: 'title', width: 44 },
    { header: 'Location', key: 'location', width: 30 },
    { header: 'Where', key: 'fit', width: 10 },
    { header: 'Fit score', key: 'score', width: 9 },
    { header: 'Decision', key: 'decision', width: 10 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Source', key: 'source', width: 13 },
    { header: 'ATS', key: 'ats', width: 12 },
    { header: 'Apply link', key: 'apply', width: 10 },
  ];
  const jobs = db
    .prepare(
      `SELECT j.id, j.company, j.title, j.location_raw, j.location_fit, r.score, r.decision, j.status, j.source, j.ats, j.apply_url, j.listing_url
       FROM jobs j LEFT JOIN rankings r ON r.job_id = j.id
       WHERE j.profile_id = ? ORDER BY r.score DESC NULLS LAST, j.company`,
    )
    .all(profileId) as Array<Record<string, string | number | null>>;
  for (const j of jobs) {
    all.addRow({
      id: j['id'],
      company: j['company'],
      title: j['title'],
      location: j['location_raw'],
      fit: j['location_fit'],
      score: j['score'],
      decision: j['decision'] ?? '',
      status: j['status'],
      source: j['source'],
      ats: j['ats'],
      apply: link((j['apply_url'] as string | null) ?? (j['listing_url'] as string)),
    });
  }
  styleSheet(all);

  await mkdir(dirname(path), { recursive: true });
  await wb.xlsx.writeFile(path);
  return path;
}
