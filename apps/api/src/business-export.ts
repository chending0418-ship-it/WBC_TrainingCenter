import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import PDFDocument from 'pdfkit';
import { ApiError, bookingStatus } from './booking.ts';
import { dateInput, integer } from './input.ts';
import { sessionRoster } from './class-coaches.ts';
import { addDays, dateAt } from './time.ts';

const reports = {
  schedule: { title: '排课明细', headers: ['开课日期', '时段', '课程名称', '课型', '教练', '训练场地', '容量', '已确认人数', '班次状态'],
    query: `SELECT date(s.starts_at, '+8 hours'),
      strftime('%H:%M',s.starts_at,'+8 hours') || '–' || strftime('%H:%M',s.ends_at,'+8 hours'), s.title,
      CASE s.class_kind WHEN 'SMALL' THEN '精品小团课' ELSE '大团队训练' END, ${sessionRoster.names}, s.venue, s.capacity,
      (SELECT count(*) FROM bookings b WHERE b.class_id=s.id AND b.status='CONFIRMED' AND b.approval_pending=0),
      CASE s.status WHEN 'CLOSED' THEN '已停开' ELSE '已发布' END
      FROM class_sessions s WHERE s.deleted_at IS NULL AND s.starts_at>=? AND s.starts_at<?
      ORDER BY s.starts_at,s.id` },
  players: { title: '队员档案', headers: ['队员姓名', '球衣号码', '出生年月', '性别', '联系人', '联系电话', '注册状态'],
    query: `SELECT c.name, c.jersey_number, c.birth_month, CASE c.gender WHEN 'MALE' THEN '男' WHEN 'FEMALE' THEN '女' END,
      p.name AS contact, p.phone, CASE r.status WHEN 'APPROVED' THEN '已通过' WHEN 'PENDING' THEN '待审核' WHEN 'RETURNED' THEN '已退回' ELSE '未注册' END
      FROM active_children c LEFT JOIN parent_contacts p ON p.user_id = (SELECT parent_id FROM parent_players WHERE player_id=c.player_id AND status='APPROVED' ORDER BY kind,parent_id LIMIT 1) LEFT JOIN registrations r ON r.player_id = c.player_id
      ORDER BY c.name, c.player_id` },
  bookings: { title: '预约历史', headers: ['队员姓名', '课程名称', '开始时间', '结束时间', '预约状态'],
    query: `SELECT c.name, b.title, strftime('%Y-%m-%d %H:%M', b.starts_at, '+8 hours'),
      strftime('%Y-%m-%d %H:%M', b.ends_at, '+8 hours'), CASE WHEN b.cancel_request_id IS NOT NULL THEN '取消待审核' ELSE CASE (${bookingStatus}) WHEN 'PENDING' THEN '待确认'
      WHEN 'CONFIRMED' THEN '已确认' WHEN 'REJECTED' THEN '已拒绝' ELSE '已取消' END END
      FROM bookings b JOIN children c ON c.player_id = b.player_id WHERE b.hour_source IS NOT NULL ORDER BY b.starts_at DESC, b.id` },
  deductions: { title:'课时扣减明细', headers:['队员','扣减时间','权益','年度','使用小时','原因','训练名称'],
    query:`SELECT c.name,strftime('%Y-%m-%d %H:%M',e.created_at,'+8 hours'),
      CASE e.source WHEN 'PASS' THEN '大团队训练年卡' WHEN 'LARGE' THEN '大团队训练' ELSE '精品小团课' END,
      nullif(e.year,0),round(-e.delta/60.0,4),e.reason,coalesce(s.title,b.title)
      FROM hour_entries e JOIN children c ON c.player_id=e.player_id LEFT JOIN bookings b ON b.id=e.booking_id
      LEFT JOIN class_sessions s ON s.id=e.training_id WHERE e.delta<0
        AND NOT (e.kind='USE' AND EXISTS(SELECT 1 FROM hour_entries r WHERE r.original=e.id)) ORDER BY e.id DESC` }

};

function csvCell(value: string) {
  const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function reportData(db: DatabaseSync, category: keyof typeof reports, query: Record<string, unknown>, preview = false) {
  const report = reports[category];
  const params: (string | number)[] = [];
  let title = report.title;
  if (category === 'schedule') {
    const from = dateInput(query.from);
    const to = dateInput(query.to);
    if (from > to) throw new ApiError(400, 'VALIDATION_ERROR', '结束日期须与开始日期相同或更晚');
    params.push(dateAt(from), dateAt(addDays(to, 1)));
    title += '_' + from + '_' + to;
  }
  if (preview) params.push(integer(Number(query.offset ?? 0), 0, Number.MAX_SAFE_INTEGER));
  const statement = db.prepare(report.query + (preview ? ' LIMIT 21 OFFSET ?' : ''));
  statement.setReturnArrays(true);
  const rows = (statement.all(...params) as unknown as unknown[][]).map(row => row.map(value => String(value ?? '')));
  return { title, headers: report.headers, rows };
}

export function schedulePreview(db: DatabaseSync, query: Record<string, unknown>) {
  const { headers, rows } = reportData(db, 'schedule', query, true);
  return { headers, rows: rows.slice(0, 20), hasNext: rows.length > 20 };
}

export function businessExport(db: DatabaseSync, category: unknown, format: unknown, query: Record<string, unknown> = {}) {
  if (typeof category !== 'string' || !Object.hasOwn(reports, category) || (format !== 'csv' && format !== 'pdf'))
    throw new ApiError(400, 'VALIDATION_ERROR', '请选择导出类别和文件格式');
  const report = reportData(db, category as keyof typeof reports, query);
  const { rows } = report;
  const filename = report.title + '.' + format;
  if (format === 'csv') return { filename, type: 'text/csv; charset=utf-8',
    body: Buffer.from('\uFEFF' + [report.headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n') };
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 32, info: { Title: report.title } });
  doc.font(fileURLToPath(new URL('../assets/NotoSansSC-Regular.ttf', import.meta.url)));
  const width = (doc.page.width - 64) / report.headers.length;
  function drawRow(cells: string[], y: number, height: number, header = false) {
    if (header) doc.rect(32, y, width * cells.length, height).fill('#f1e8ea');
    cells.forEach((cell, i) => doc.fillColor('#30272a').text(cell, 37 + width * i, y + 5, { width: width - 10 }));
    doc.moveTo(32, y + height).lineTo(32 + width * cells.length, y + height).strokeColor('#ded6d8').stroke();
    return y + height;
  }
  function pageHeading() {
    doc.fontSize(18).text('WBC 俱乐部 · ' + report.title, 32, 28);
    doc.fontSize(10).text('共 ' + rows.length + ' 条记录', 32, 58);
    return drawRow(report.headers, 83, 28, true);
  }
  let y = pageHeading();
  for (const row of rows) {
    const height = Math.max(25, ...row.map(cell => doc.heightOfString(cell, { width: width - 10 }) + 12));
    if (y + height > doc.page.height - 32) {
      doc.addPage();
      y = pageHeading();
    }
    y = drawRow(row, y, height);
  }
  doc.end();
  return { filename, type: 'application/pdf', body: doc };
}
