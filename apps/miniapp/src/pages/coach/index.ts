import type { CoachLesson, CoachSchedule, InternalTraining } from '../../../../../packages/shared/contracts.js';
import { addDays, mondayOfWeek } from '../../lib/private-availability';
import { chooseCoachPhoto, coachIdentity, coachLabel } from '../../lib/coach-avatar';
import { errorMessage } from '../../lib/request';
import { canSwitchRole, switchRole, allowPage, roleRequest, readVersion, invalidateRead, hasFreshRead } from '../../lib/session';
import { dateLabel, localTimestamp, timeRange } from '../../lib/display';

type Period = 'today' | 'week';
type Day = {
  date: string; label: string;
  lessons: ((CoachLesson | InternalTraining) & { key: string; hours: string; started: boolean; coaches: string })[];
};
function schedulePath(period: Period, date: string) {
  return '/api/coach/me/schedule?period=' + period + (date && period === 'week' ? '&date=' + date : '') + '&includeInternal=1';
}

function groupLessons({ lessons, internalTrainings = [] }: CoachSchedule): Day[] {
  const days = new Map<string, Day>();
  const agenda = [...lessons, ...internalTrainings].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  for (const lesson of agenda) {
    const date = localTimestamp(lesson.startsAt).slice(0, 10);
    let day = days.get(date);
    if (!day) {
      day = { date, label: dateLabel(date), lessons: [] };
      days.set(date, day);
    }
    day.lessons.push({
      ...lesson,
      coaches: lesson.type === 'INTERNAL' ? coachLabel(lesson.coachName) : '',
      key: lesson.type + '-' + lesson.id,
      hours: timeRange(lesson.startsAt, lesson.endsAt),
      started: Date.parse(lesson.startsAt) <= Date.now()
    });
  }
  return [...days.values()];
}

Page({
  data: {
    authorized: false,
    identity: coachIdentity(''), hasProfile: false, uploading: false, period: 'week' as Period, date: '', weekStart: '', canSwitch: false,
    expandedPlan: '', rangeLabel: '', days: [] as Day[], loading: true, error: ''
  },
  requestNumber: 0,
  shownVersion: 0,
  currentWeek: '',
  onUnload() { this.requestNumber++; },
  onShow() {
    const authorized = allowPage('COACH');
    this.setData({ authorized, canSwitch: canSwitchRole() });
    if (authorized && (!this.shownVersion || this.shownVersion !== readVersion(schedulePath(this.data.period, this.data.date)))) void this.refresh();
  },
  async onPullDownRefresh() {
    try {
      if (!this.data.authorized || this.data.loading) return;
      // Today and the current week may both hold the same training changed by an administrator.
      if (!this.data.date || this.data.date === this.currentWeek) {
        invalidateRead(schedulePath('today', ''));
        invalidateRead(schedulePath('week', ''));
        if (this.currentWeek) invalidateRead(schedulePath('week', this.currentWeek));
      } else {
        invalidateRead(schedulePath(this.data.period, this.data.date));
      }
      await this.refresh();
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  async setPhoto() {
    if (!this.data.hasProfile || this.data.uploading) return;
    this.setData({uploading:true});
    try {
      const {image} = await chooseCoachPhoto();
      const {avatarKey} = await roleRequest<{avatarKey:string}>('COACH', '/api/coach/me/avatar','PUT',{image});
      this.setData({'identity.avatarUrl':coachIdentity('',avatarKey).avatarUrl});
      wx.showToast({title:'照片已保存'});
    } catch (error) {
      if (!String((error as {errMsg?:string}).errMsg).includes('cancel')) wx.showToast({title:errorMessage(error),icon:'none'});
    } finally { this.setData({uploading:false}); }
  },
  togglePlan(event: WechatMiniprogram.TouchEvent) {
    const key = event.currentTarget.dataset.key;
    this.setData({ expandedPlan: this.data.expandedPlan === key ? '' : key });
  },
  switchRole,
  changeWeek(event: WechatMiniprogram.TouchEvent) {
    const step = Number(event.currentTarget.dataset.step);
    if (!this.data.weekStart) return;
    this.setData({ date: addDays(this.data.weekStart, step * 7) });
    this.shownVersion = 0;
    void this.loadPeriod('week');
  },
  changePeriod(event: WechatMiniprogram.TouchEvent) {
    const period = event.currentTarget.dataset.period as Period;
    if (period === this.data.period && !this.data.date) return;
    this.setData({ date: '' });
    void this.loadPeriod(period);
  },
  refresh() { return this.loadPeriod(this.data.period); },
  async loadPeriod(period: Period) {
    const current = ++this.requestNumber;
    const path = schedulePath(period, this.data.date);
    if (!hasFreshRead(path)) {
      const changing = period !== this.data.period;
      if (changing) this.shownVersion = 0;
      this.setData({ period, loading: !this.shownVersion, error: '' });
    }
    try {
      const result = await roleRequest<CoachSchedule>('COACH', path);
      if (current !== this.requestNumber) return;
      if (!this.data.date) this.currentWeek = mondayOfWeek(result.from);
      this.shownVersion = readVersion(path);
      this.setData({
        period, loading: false, error: '', identity: coachIdentity(result.coachName, result.avatarKey, result.surname), hasProfile: Boolean(result.coachName), weekStart: result.from, days: groupLessons(result),
        rangeLabel: result.from === result.to ? dateLabel(result.from) : dateLabel(result.from) + ' – ' + dateLabel(result.to)
      });
    } catch (error) {
      if (current === this.requestNumber) this.setData({ period, loading: false, error: errorMessage(error) });
    }
  }
});
