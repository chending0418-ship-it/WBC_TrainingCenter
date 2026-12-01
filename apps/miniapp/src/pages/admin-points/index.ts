import type { HourAccount } from '../../../../../packages/shared/contracts.js';
import { allowPage, invalidateRead, readVersion } from '../../lib/session';
import { staffApi, staffWrite, confirmAction } from '../../lib/staff';
import { errorMessage } from '../../lib/client';
import { datetime } from '../../lib/display';

const modes = ['开通大团队训练年卡', '增加大团队训练课时', '增加精品小团课课时', '调整大团队训练课时', '调整精品小团课课时'];
const sources = ['PASS', 'LARGE', 'SMALL', 'LARGE', 'SMALL'];
type Entry = HourAccount['entries'][number] & { date: string; undo: boolean };
Page({
  data: {
    todayYear: Number(new Date(Date.now() + 28800000).toISOString().slice(0, 4)),
    authorized: false,
    id: '',
    name: '',
    jerseyNumber: '',
    currentAnnual: false,
    form: false,
    adjusting: false,
    year: Number(new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 4)),
    modes,
    credits: modes.slice(0, 3),
    adjustments: modes.slice(3),
    mode: 0,
    packs:[20,30,40,50],
    amount: '',
    reason: '',
    busy: false,
    loading: false,
    error: '',
    summary: null as HourAccount | null,
    rows: [] as Entry[],
    next: null as number | null,
    original: 0,
    trainingIndex: 0,
    choices: [{ id: '', label: '不关联训练' }],
    choiceNext: '' as string | null
  },
  sequence: 0,
  shownVersion: 0,
  path() {
    return '/accounts/' + encodeURIComponent(this.data.id) + '?year=' + this.data.year;
  },
  onLoad(o) {
    const mode = o.mode === 'adjust' ? 3 : Math.max(0, Math.min(4, Number(o.mode) || 0));
    this.setData({
      id: o.userId || '',
      mode, amount: mode===1?'20':'',
      form: o.form === '1',
      adjusting: mode >= 3,
      original: Number(o.original) || 0,
      year: Number(o.year) || this.data.year
    });
  },
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    if (
      authorized &&
      this.data.id &&
      !this.data.loading &&
      (!this.shownVersion || this.shownVersion !== readVersion('/api/admin' + this.path()))
    )
      void this.load();
  },
  async onPullDownRefresh() {
    try {
      if (this.data.authorized && this.data.id && !this.data.loading && !this.data.busy) {
        invalidateRead('/api/admin' + this.path());
        await this.load();
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  onUnload() {
    this.sequence++;
  },
  pickPlayer() {
    if (this.data.busy) return;
    wx.navigateTo({
      url: '/pages/admin-family-picker/index?finance=1',
      events: {
        familySelected: (p: { id: string; label: string }) => {
          if (p.id === this.data.id) return;
          this.setData({
            id: p.id,
            name: p.label,
            jerseyNumber: '',
            currentAnnual: false,
            summary: null,
            original: 0,
            amount: this.data.mode===1?'20':'',
            reason: '',
            rows: [],
            next: null
          });
          void this.load();
        }
      }
    });
  },
  selectYear(e: WechatMiniprogram.PickerChange) {
    if (Number(e.detail.value) === this.data.year) return;
    this.setData({ year: Number(e.detail.value), summary: null, rows: [], next: null, original: 0 });
    void this.load();
  },
  openForm(e: WechatMiniprogram.TouchEvent) {
    const mode = Number(e.currentTarget.dataset.mode) || 0;
    this.navigateForm(mode, 0);
  },
  navigateForm(mode: number, original: number) {
    if (this.data.busy || !this.data.id) return;
    wx.navigateTo({
      url:
        '/pages/admin-points/index?form=1&userId=' +
        encodeURIComponent(this.data.id) +
        '&year=' +
        this.data.year +
        '&mode=' +
        mode +
        '&original=' +
        original
    });
  },
  selectPack(e:WechatMiniprogram.PickerChange) {
    this.setData({amount:String(this.data.packs[Number(e.detail.value)])});
  },
  selectMode(e: WechatMiniprogram.PickerChange) {
    this.setData({
      mode: Number(e.detail.value) + (this.data.adjusting ? 3 : 0),
      original: 0,
      reason: '',
      amount: !this.data.adjusting && Number(e.detail.value)===1?'20':''
    });
  },
  change(e: WechatMiniprogram.Input) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },
  async load(before?: number) {
    const seq = ++this.sequence;
    this.setData({ loading: true, error: '' });
    try {
      const data = await staffApi<
        HourAccount & { childName: string; jerseyNumber: string | null; currentAnnual: number }
      >(this.path() + (before ? '&before=' + before : ''));
      if (seq !== this.sequence) return;
      if (!before) this.shownVersion = readVersion('/api/admin' + this.path());
      const rows = data.entries.map((e) => ({
        ...e,
        date: datetime(e.createdAt),
        undo: ['OPEN', 'CREDIT', 'ADJUST'].includes(e.kind) && !e.reversedBy
      }));
      this.setData({
        name: data.childName,
        jerseyNumber: data.jerseyNumber || '',
        currentAnnual: !!data.currentAnnual,
        summary: data,
        next: data.next,
        rows: before ? this.data.rows.concat(rows) : rows
      });
    } catch (e) {
      if (seq === this.sequence) this.setData({ error: errorMessage(e) });
    } finally {
      if (seq === this.sequence) this.setData({ loading: false });
    }
  },
  retry() {
    if (!this.data.loading && this.data.id) void this.load();
  },
  more() {
    if (this.data.next && !this.data.loading) void this.load(this.data.next);
  },
  reverse(e: WechatMiniprogram.TouchEvent) {
    this.navigateForm(0, Number(e.currentTarget.dataset.id));
  },
  async trainings() {
    const cursor = this.data.choiceNext;
    if (cursor === null) return;
    try {
      const page = await staffApi<{
        rows: { id: string; title: string; startsAt: string }[];
        next: string | null;
      }>('/past-training?view=choices' + (cursor ? '&after=' + encodeURIComponent(cursor) : ''));
      if (this.data.choiceNext !== cursor) return;
      this.setData({
        choices: this.data.choices.concat(
          page.rows.map((r) => ({ id: r.id, label: datetime(r.startsAt) + ' · ' + r.title }))
        ),
        choiceNext: page.next
      });
    } catch (e) {
      this.setData({ error: errorMessage(e) });
    }
  },
  selectTraining(e: WechatMiniprogram.PickerChange) {
    this.setData({ trainingIndex: Number(e.detail.value) });
  },
  async save() {
    const { id, busy, mode, year, original, amount, reason, name } = this.data;
    if (busy || !id) return;
    const minutes = Math.round(Number(amount) * 60),
      kind = original ? 'REVERSE' : mode === 0 ? 'OPEN' : mode < 3 ? 'CREDIT' : 'ADJUST';
    if (!reason.trim()) return this.setData({ error: '请填写办理原因。' });
    if (
      !original &&
      mode > 0 &&
      (!minutes ||
        !Number.isSafeInteger(minutes) ||
        Math.abs(Number(amount) * 60 - minutes) > 0.00001 ||
        (mode < 3 && minutes < 0))
    )
      return this.setData({ error: '请输入有效的小时数，最小单位为一分钟。' });
    this.setData({ busy: true, error: '' });
    try {
      const action = original ? '撤销记录' : modes[mode];
      if (
        !(await confirmAction(
          action,
          name +
            ' · ' +
            (mode===0 ? year + ' 年 · ' : '') +
            action +
            (original || !mode ? '' : ' ' + amount + ' 小时'),
          '确认'
        ))
      )
        return;
      await staffWrite(
        '/accounts/' + encodeURIComponent(id) + '/ledger',
        original
          ? { kind, original, reason }
          : {
              kind,
              source: sources[mode],
              year,
              reason,
              minutes,
              trainingId:
                kind === 'ADJUST' && minutes < 0 ? this.data.choices[this.data.trainingIndex].id : undefined
            }
      );
      if (this.data.form) wx.navigateBack();
      else await this.load();
      wx.showToast({ title: '已保存' });
    } catch (e) {
      this.setData({ error: errorMessage(e) });
    } finally {
      this.setData({ busy: false });
    }
  }
});
