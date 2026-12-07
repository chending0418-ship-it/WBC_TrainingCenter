import { allowPage, fetchAdminFile } from '../../lib/session';
import { errorMessage } from '../../lib/request';
import { localTimestamp } from '../../lib/display';
import { mondayOfWeek } from '../../lib/private-availability';
import { staffApi } from '../../lib/staff';

const categories = [{ key: 'players', label: '队员档案' }, { key: 'bookings', label: '预约历史' }, { key: 'deductions', label: '课时扣减明细' }, { key: 'schedule', label: '排课明细' }];
// Exported CSV quotes every field. Embedded commas, quotes and line breaks belong to the cell.
function csvRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  const csv = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i];
    if (ch === '"') {
      if (quoted && csv[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && ch === ',') { row.push(cell); cell = ''; }
    else if (!quoted && ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (quoted || ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

Page({
  filePath: '', rows: [] as string[][], alive: true,
  data: { from: '', to: '', hasNext: false, queried: false, authorized: false, categories, formats: ['CSV', 'PDF'], category: 0, format: 0, busy: false, error: '',
    headers: [] as string[], preview: [] as string[][], total: 0, offset: 0 },
  onShow() {
    const today = localTimestamp(Date.now()).slice(0, 10);
    this.setData({ authorized: allowPage('ADMIN'), from: this.data.from || mondayOfWeek(today), to: this.data.to || today });
  },
  onUnload() { this.alive = false; this.clearFile(); },
  clearFile() {
    if (this.filePath) wx.getFileSystemManager().unlink({ filePath: this.filePath });
    this.filePath = '';
    this.rows = [];
  },
  select(event: WechatMiniprogram.PickerChange) {
    if (event.currentTarget.dataset.field === 'format' && categories[this.data.category].key === 'schedule') {
      this.setData({ format: Number(event.detail.value), error: '' }); return;
    }
    this.clearFile();
    this.setData({ [event.currentTarget.dataset.field]: Number(event.detail.value), queried: false, headers: [], preview: [], error: '' });
  },
  changeDate(event: WechatMiniprogram.PickerChange) {
    this.clearFile();
    this.setData({ [event.currentTarget.dataset.field]: String(event.detail.value), queried: false, headers: [], preview: [], error: '' });
  },
  async query(offset = 0) {
    if (this.data.busy) return;
    this.setData({ busy: true, error: '' });
    try {
      const { from, to } = this.data;
      if (from > to) throw Error('结束日期须与开始日期相同或更晚');
      const result = await staffApi<{headers: string[]; rows: string[][]; hasNext: boolean}>(
        '/exports/schedule?format=preview&from=' + from + '&to=' + to + '&offset=' + offset);
      if (this.alive) this.setData({ queried: true, headers: result.headers, preview: result.rows, offset, hasNext: result.hasNext });
    } catch (error) { if (this.alive) this.setData({ error: errorMessage(error) }); }
    finally { if (this.alive) this.setData({ busy: false }); }
  },
  queryRange() { void this.query(); },
  page(event: WechatMiniprogram.TouchEvent) {
    const offset = this.data.offset + Number(event.currentTarget.dataset.step) * 20;
    if (categories[this.data.category].key === 'schedule') { void this.query(offset); return; }
    this.setData({ offset, preview: this.rows.slice(offset, offset + 20) });
  },
  async open() {
    if (this.data.busy) return;
    this.clearFile();
    const schedule = categories[this.data.category].key === 'schedule';
    this.setData({ busy: true, error: '', ...(schedule ? {} : {headers: [], preview: []}) });
    try {
      const category = categories[this.data.category];
      const format = this.data.formats[this.data.format].toLowerCase();
      const data = await fetchAdminFile(category.key + '?format=' + format + (schedule ? '&from=' + this.data.from + '&to=' + this.data.to : ''));
      if (!this.alive) return;
      const fs = wx.getFileSystemManager();
      this.filePath = wx.env.USER_DATA_PATH + '/WBC-' + (schedule ? '排课明细_' + this.data.from + '_' + this.data.to : category.key) + '.' + format;
      fs.writeFileSync(this.filePath, data);
      if (format === 'pdf') { await wx.openDocument({ filePath: this.filePath, fileType: 'pdf', showMenu: true }); return; }
      if (schedule) { await wx.shareFileMessage({ filePath: this.filePath }); return; }
      const [headers, ...rows] = csvRows(String(fs.readFileSync(this.filePath, 'utf8')));
      this.rows = rows;
      this.setData({ headers, total: rows.length, offset: 0, preview: rows.slice(0, 20) });
    } catch (error) { if (this.alive) this.setData({ error: errorMessage(error) }); }
    finally { if (this.alive) this.setData({ busy: false }); }
  }
});
