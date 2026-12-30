import { errorMessage } from '../../lib/request';
import { allowPage, invalidateRead, switchRole } from '../../lib/session';
import { dateLabel, timeRange } from '../../lib/display';
import { addDays, mondayOfWeek } from '../../lib/private-availability';
import { adminWeekPath, agendaSummary, weekDates } from '../../lib/week-agenda';
import { coachLabel } from '../../lib/coach-avatar';
import type { AdminAgendaItem } from '../../../../../packages/shared/contracts.js';
import { staffContext, staffApi } from '../../lib/staff';

type Queue = { applications: { total: number }; bookings: { total: number } };
type WeekDay = { date: string; label: string; lessons: {
  id: string; title: string; time: string; venue: string; started: boolean; kind: string; internal: boolean; coaches: string;
}[] };

function rangeLabel(first: string, today: string) {
  const end = addDays(first, 6);
  const year = (date: string) => date.slice(0, 4);
  return (year(first) !== year(today) ? year(first) + '年' : '') + dateLabel(first) + ' — ' +
    (year(first) !== year(end) ? year(end) + '年' : '') + dateLabel(end);
}

Page({
  data: {
    authorized: false, error: '', loading: true, weekStart: '', weekLabel: '', thisWeek: '', today: '',
    agendaOpen: false, agendaSummary: '', days: [] as WeekDay[], groupCount: 0, occupied: 0, privateCount: 0,
    queue: null as Queue | null,
    shortcuts: [
      { page: 'admin-announcements', label: '公告', icon: 'announcements' },
      { page: 'admin-bookings', label: '预约', icon: 'bookings' },
      { page: 'admin-schedule', label: '排课', icon: 'schedule' },
      { page: 'admin-parents', label: '队员', icon: 'roster' },
      { page: 'admin-coaches', label: '教练', icon: 'coaches' },
      { page: 'admin-roles', label: '家长', icon: 'parents' }
    ]
  },
  request: 0,
  selectedWeek: '',
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    if (authorized) void this.refresh();
  },
  onUnload() {
    this.request++;
  },
  async onPullDownRefresh() {
    try {
      if (!this.data.authorized || this.data.loading) return;
      if (this.data.weekStart) invalidateRead('/api/admin' + adminWeekPath(this.data.weekStart));
      invalidateRead('/api/admin/overview?queue=1');
      await this.refresh();
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  changeWeek(event: WechatMiniprogram.TouchEvent) {
    const step = Number(event.currentTarget.dataset.step);
    const week = step ? addDays(this.data.weekStart, step * 7) : this.data.thisWeek;
    if (!week || week === this.data.weekStart) return;
    this.selectedWeek = week === this.data.thisWeek ? '' : week;
    this.setData({ weekStart: week, weekLabel: rangeLabel(week, this.data.today) });
    void this.refresh();
  },
  toggleAgenda() {
    this.setData({ agendaOpen: !this.data.agendaOpen });
  },
  async refresh() {
    const request = ++this.request;
    this.setData({ error: '', loading: true });
    try {
      const { today } = await staffContext();
      if (request !== this.request) return;
      const thisWeek = mondayOfWeek(today);
      const first = this.selectedWeek || thisWeek;
      this.setData({ today, thisWeek, weekStart: first, weekLabel: rangeLabel(first, today) });
      const [classes, queue] = await Promise.all([
        staffApi<AdminAgendaItem[]>(adminWeekPath(first)),
        staffApi<Queue>('/overview?queue=1')
      ]);
      if (request !== this.request) return;
      const days: WeekDay[] = weekDates(first).map(day => ({
        date: day.date, label: dateLabel(day.date) + ' ' + day.weekday, lessons: []
      }));
      let groupCount = 0, occupied = 0, privateCount = 0, internalCount = 0, courseCount = 0;
      for (const row of classes) {
        if (row.type === 'GROUP') {
          if (!row.bookable) continue;
          if(row.classKind==='SMALL')privateCount++;else groupCount++;
          occupied += row.bookedCount;
        }
        const internal = row.type === 'INTERNAL';
        if (internal) internalCount++;
        else courseCount++;
        const day = days.find(item => item.date === row.date);
        day?.lessons.push({
          id: row.id, title: row.title, started: Date.parse(row.startsAt) <= Date.now(),
          kind: internal ? '内部训练' : row.type === 'GROUP' && row.classKind === 'SMALL' ? '精品小团课' : '大团队训练',
          time: timeRange(row.startsAt, row.endsAt), venue: row.venue, internal, coaches: internal ? coachLabel(row.coachName) : ''
        });
      }
      this.setData({ groupCount, occupied, privateCount, agendaSummary: agendaSummary(courseCount, internalCount),
        days: days.filter(day => day.lessons.length), queue, loading: false });
    } catch (error) {
      if (request === this.request) this.setData({ loading: false, error: errorMessage(error) });
    }
  },
  switchRole
});
