import type { ConversionPreview } from '../../../../../packages/shared/contracts.js';
import { allowPage, invalidateRead } from '../../lib/session';
import { errorMessage, RequestError } from '../../lib/request';
import { datetime, time } from '../../lib/display';
import { confirmAction, staffApi, staffWrite } from '../../lib/staff';

const label = { LARGE: '大团队训练', SMALL: '精品小团课', PASS: '大团队训练年卡' };
const state = { HELD: '已占用', SETTLED: '已结算', PENDING: '待确认', CANCELLING: '取消待审核' };
const phase = { BEFORE: '未开课', DURING: '上课中', AFTER: '已下课' };
const h = (n: number) => Number((n / 60).toFixed(2)) + ' 小时';
const choices = ['', 'D', 'W', 'K'];
function counters(values: string[], seats: ConversionPreview['seats']) {
  return {
    left: values.filter((v) => !v).length,
    kept: values.filter((v) => v === 'K').length,
    waived: values.filter((v) => v === 'W').length,
    debts: values.filter((v) => v === 'D').length,
    amount: h(seats.reduce((sum, s, i) => sum + (values[i] === 'D' ? s.shortage : 0), 0))
  };
}
function details(preview: ConversionPreview) {
  const { seats, last } = preview;
  const values: string[] = seats.map((s) => (s.shortage ? '' : 'T'));
  return {
    preview,
    values,
    ...counters(values, seats),
    when:
      preview.startsAt.slice(0, 4) +
      ' 年 ' +
      datetime(preview.startsAt) +
      '–' +
      time(preview.endsAt) +
      ' · ' +
      phase[preview.phase],
    lastTime: last ? datetime(last.createdAt) : '',
    rows: seats.map((s) => ({
      id: s.bookingId,
      name: s.name + (s.jersey ? '  #' + s.jersey : ''),
      status: s.waived && ['HELD', 'SETTLED'].includes(s.state) ? '不占课时' : state[s.state],
      history:
        s.previous === 'DEBT'
          ? '上次转课欠 ' + h(s.previousDebt)
          : s.previous === 'KEEP'
            ? '上次保留原计费'
            : s.previous === 'WAIVE'
              ? '上次转课免扣'
              : '',
      old: s.waived ? '本次免扣' : label[s.source],
      target: label[s.target],
      balance:
        s.available === null ? '开课年度有效' : s.available < 0 ? '已欠 ' + h(-s.available) : '可用 ' + h(s.available),
      shortage: s.shortage,
      result: s.shortage
        ? '缺 ' + h(s.shortage)
        : s.unchanged
          ? '原计费已匹配'
          : s.waived
            ? s.state === 'SETTLED'
              ? '按新课型扣费'
              : '按新课型占用'
            : s.target === 'PASS'
              ? '年卡覆盖'
              : s.state === 'SETTLED'
                ? '冲正后重扣'
                : '转移占用'
    }))
  };
}

Page({
  data: {
    busy: false,
    loading: false,
    error: '',
    reason: '',
    confirmDebt: false,
    confirmKeep: false,
    options: ['请选择处理方式', '允许欠课时', '本次免扣', '保留原计费'],
    labels: label,
    info: null as ReturnType<typeof details> | null
  },
  path: '',
  sequence: 0,
  onLoad(options) {
    if (!allowPage('ADMIN') || !options.id) return;
    this.path = '/class-sessions/' + encodeURIComponent(options.id) + '/conversion';
    void this.load();
  },
  onUnload() {
    this.sequence++;
  },
  async onPullDownRefresh() {
    try {
      if (this.path && !this.data.busy && !this.data.loading) await this.load(true);
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  async load(fresh = false) {
    const sequence = ++this.sequence;
    if (fresh) invalidateRead('/api/admin' + this.path);
    this.setData({ loading: true, error: '', info: null, reason: '', confirmDebt: false, confirmKeep: false });
    try {
      const data = await staffApi<ConversionPreview>(this.path);
      if (sequence === this.sequence) this.setData({ info: details(data) });
    } catch (error) {
      if (sequence === this.sequence) this.setData({ error: errorMessage(error) });
    } finally {
      if (sequence === this.sequence) this.setData({ loading: false });
    }
  },
  select(e: WechatMiniprogram.PickerChange) {
    const info = this.data.info;
    if (this.data.busy || !info) return;
    const values = info.values.slice();
    const i = Number(e.currentTarget.dataset.index);
    values[i] = choices[Number(e.detail.value)];
    this.setData({
      info: { ...info, values, ...counters(values, info.preview.seats) },
      confirmDebt: false,
      confirmKeep: false
    });
  },
  reason(e: WechatMiniprogram.Input) {
    this.setData({ reason: e.detail.value });
  },
  check(e: WechatMiniprogram.CheckboxGroupChange) {
    this.setData({ confirmDebt: e.detail.value.includes('debt'), confirmKeep: e.detail.value.includes('keep') });
  },
  async submit() {
    const { busy, info, reason, confirmDebt, confirmKeep } = this.data;
    if (busy || !info || info.left || (info.debts && !confirmDebt) || (info.kept && !confirmKeep)) return;
    if (!reason.trim()) {
      this.setData({ error: '请填写转换原因' });
      return;
    }
    this.setData({ busy: true, error: '' });
    const { preview, debts, amount, waived, kept } = info;
    try {
      const message =
        preview.title +
        ' 将转为' +
        label[preview.to] +
        '，保留 ' +
        preview.seats.length +
        ' 个名额。免扣 ' +
        waived +
        ' 人，保留原计费 ' +
        kept +
        ' 人。' +
        (debts ? debts + ' 人新增欠课 ' + amount + '，同类充值自动抵扣。' : '');
      if (!(await confirmAction('确认转换课型', message, '确认转换'))) return;
      await staffWrite(this.path, {
        revision: preview.revision,
        reason: reason.trim(),
        choices: info.values.join(''),
        confirmDebt,
        confirmKeep
      });
      wx.navigateBack({ success: () => wx.showToast({ title: '已转为' + label[preview.to], icon: 'none' }) });
    } catch (error) {
      if (error instanceof RequestError && error.code === 'CONVERSION_CHANGED') {
        await this.load(true);
        wx.showToast({ title: error.message, icon: 'none' });
      } else this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  }
});
