import { coachIdentity, coachLabel } from '../../lib/coach-avatar';
import { familyContext, familyPlayersPath, parentAccountId, invalidateRead, readVersion, showParentTab, wechatIdentity } from '../../lib/session';
import type { Booking, BookingQuote, BookingSelection, Coach, Course, FamilyPlayer, Schedule } from '../../../../../packages/shared/contracts.js';
import { api, errorMessage, RequestError } from '../../lib/client';
import { privateTimeline, mondayOfWeek } from '../../lib/private-availability';
import { datetime, localTimestamp, time, timeRange } from '../../lib/display';
import { requestOnSubmit } from '../../lib/subscription-request';

import { saveReminder, takeCourseReminder } from '../../lib/registration';
import type { CourseReminder } from '../../lib/registration';
import { adjacentWeek, goToAgendaDay, weekAgenda } from '../../lib/week-agenda';

type VisibleCourse = Course & { hours: string; coachLabel: string; action: string; unavailable: boolean };
type PrivateDay = { date: string; label: string; ranges: ReturnType<typeof privateTimeline> };

function weekPath(date: string) { return '/api/schedule?week=' + mondayOfWeek(date); }

type Confirmation = {
  playerId: string; playerName: string; selection: BookingSelection; revision: string; title: string; when: string; coach: string;
  annual:boolean;usingPass:boolean;funding:string; refund:string; insufficient:boolean; venue: string; points: number; refundPoints: number;
};

Page({
  data: {
    authorized: false,
    mode: 'GROUP' as BookingSelection['type'],
    today: '',
    lastDate: '',
    date: '',
    dates: [] as ReturnType<typeof weekAgenda>['dates'],
    weekLabel: '',
    hasPrevious: false,
    hasNext: false,
    loading: true,
    error: '',
    groups: [] as ReturnType<typeof weekAgenda<VisibleCourse>>['groups'],
    total: 0,
    playerPrompt: null as { title: string; selection: BookingSelection; players: FamilyPlayer[] } | null,
    coaches: [] as (Coach & ReturnType<typeof coachIdentity>)[],
    coachIndex: 0,
    privateDays: [] as PrivateDay[],
    selectedRange: '',
    selectedStart: '',
    slotLoading: false,
    slotError: '',
    detail: null as { heading: string; title: string; body: string } | null,
    confirmation: null as Confirmation | null,
    registrationPrompt: null as (CourseReminder & { newPlayer: boolean; linkPending: boolean; playerId?: string }) | null,
    booking: false
  },

  coursesByDate: new Map<string, Course[]>(),
  approvedCount: 0,
  familyVersion: 0,
  familyPath: familyPlayersPath(),
  scheduleRequest: 0,
  slotsRequest: 0,
  renderedVersion: 0,
  schedulePath: '',
  coachVersion: 0,
  preferredCoachId: '',
  nextCourseStart: Infinity,
  slotsPath: '',
  slotsVersion: 0,
  pendingReminder: null as CourseReminder | null,
  visible: false,
  quoteSequence: 0,
  onHide() {
    this.visible = false;
    this.closeDetail();
    this.dismissRegistration();
    this.dismissQuote();
  },
  onUnload() {
    this.visible = false;
    this.scheduleRequest++;
    this.slotsRequest++;
    this.dismissQuote();
  },
  onShow() {
    const authorized = showParentTab(this);
    this.visible = authorized;
    if (authorized !== this.data.authorized) this.setData({ authorized });
    if (!authorized) return;
    this.syncTabOverlay();
    this.pendingReminder = takeCourseReminder() ?? this.pendingReminder;
    if (!this.renderedVersion || this.renderedVersion !== readVersion(this.schedulePath) || this.familyVersion !== readVersion(this.familyPath) || this.pendingReminder) {
      void this.refresh();
    } else if (Date.now() >= this.nextCourseStart) {
      void this.selectDate(this.data.date);
    }
  },

  async onPullDownRefresh() {
    try {
      if (this.data.authorized && !this.data.booking) {
        void this.selectComponent('#clubNotice')?.refresh(true);
        invalidateRead(this.familyPath);
        invalidateRead(this.schedulePath);
        await this.refresh();
      }
    } finally {
      wx.stopPullDownRefresh();
    }
  },

  async refresh(anchor?: string | WechatMiniprogram.TouchEvent) {
    const request = ++this.scheduleRequest;
    if (this.data.error) this.setData({ error: '', loading: !this.data.today });
    try {
      const reminder = this.pendingReminder;
      const preferred = reminder?.date || (typeof anchor === 'string' ? anchor : this.data.date) || localTimestamp(Date.now()).slice(0,10);
      const path = weekPath(preferred);
      const year = preferred.slice(0, 4);
      const [schedule, family] = await Promise.all([api<Omit<Schedule,'coaches'>>(path), familyContext(year)]);
      if (request !== this.scheduleRequest) return;
      this.approvedCount = family.players.filter(row => row.status === 'APPROVED').length;
      this.familyPath = familyPlayersPath(year);
      this.familyVersion = readVersion(this.familyPath);
      this.schedulePath = path;
      this.renderedVersion = readVersion(path);
      this.coursesByDate = new Map();
      for (const course of schedule.courses) {
        const day = localTimestamp(course.startsAt).slice(0, 10);
        const daily = this.coursesByDate.get(day);
        if (daily) daily.push(course);
        else this.coursesByDate.set(day, [course]);
      }
      this.pendingReminder = null;
      const date = preferred >= schedule.today && preferred <= schedule.lastDate ? preferred : schedule.today;
      this.setData({ today: schedule.today,lastDate: schedule.lastDate,loading: false,error: '' });
      await this.selectDate(date);
      if (reminder?.selection.type === 'GROUP' && date === reminder.date && this.visible) {
        const id = reminder.selection.classSessionId;
        if (schedule.courses.some(course => course.id === id)) wx.nextTick(() => wx.pageScrollTo({ selector: '#agenda-' + date, duration: 200 }));
      }
    } catch (error) {
      if (request === this.scheduleRequest) this.setData({ error: errorMessage(error), loading: false });
    }
  },

  selectDate(date: string) {
    const now = new Date().toISOString();
    const week = weekAgenda(date, this.data.today, this.data.lastDate, this.coursesByDate);
    this.nextCourseStart = Infinity;
    const groups = week.groups.map(day => ({ ...day, lessons: day.lessons.map(course => {
      if (course.startsAt > now) this.nextCourseStart = Math.min(this.nextCourseStart, Date.parse(course.startsAt));
      let action = '预约';
      if (course.bookedByMe && this.approvedCount === 1) action = '该队员已预约';
      else if (course.startsAt <= now) action = '已开课';
      else if (course.bookedCount >= course.capacity) action = '已满员';
      return { ...course, coachLabel: coachLabel(course.coachName), hours: timeRange(course.startsAt, course.endsAt), action, unavailable: action !== '预约' };
    }) }));
    this.setData({ date, ...week, groups });

  },

  changeWeek(event: WechatMiniprogram.TouchEvent) {
    const { date, today, lastDate, booking } = this.data;
    if (booking || !date) return;
    const next = adjacentWeek(date, Number(event.currentTarget.dataset.step), today, lastDate);
    if (next) {
      void this.refresh(next);
    }
  },

  jumpDay(event: WechatMiniprogram.TouchEvent) {
    const day = this.data.dates.find(item => item.date === event.currentTarget.dataset.date);
    if (day && !day.outside && !this.data.booking) goToAgendaDay(day.date, day.count);
  },

  openPlan(event: WechatMiniprogram.TouchEvent) {
    const course = this.data.groups.flatMap(day => day.lessons).find(row => row.id === event.currentTarget.dataset.id);
    if (!course || this.data.booking) return;
    this.setData({ detail: { heading: '训练计划', title: course.title, body: course.trainingPlan || '这节课暂未填写训练计划。' } });
    this.syncTabOverlay();
  },
  closeDetail() {
    if (this.data.detail) {
      this.setData({ detail: null });
      this.syncTabOverlay();
    }
  },

  bookGroup(event: WechatMiniprogram.TouchEvent) {
    void this.startBooking({ type: 'GROUP', classSessionId: String(event.currentTarget.dataset.id) });
  },

  async startBooking(selection: BookingSelection) {
    if (this.data.booking || this.data.playerPrompt || this.data.confirmation || this.data.registrationPrompt) return;
    const sequence = ++this.quoteSequence;
    this.setData({ booking: true });
    const course=selection.type==='GROUP'?this.data.groups.flatMap(d=>d.lessons).find(c=>c.id===selection.classSessionId):null;
    if(!course){this.setData({booking:false});return;}
    const year=localTimestamp(course.startsAt).slice(0,4);
    let family;
    try {
      family = await familyContext(year);
    } catch (error) {
      if (sequence === this.quoteSequence) wx.showToast({ title: errorMessage(error), icon: 'none' });
      return;
    } finally {
      this.setData({ booking: false });
    }
    if (!this.visible || sequence !== this.quoteSequence) return;
    const eligible = family.players.filter(row => row.status === 'APPROVED');
    if (eligible.length > 1) {
      this.setData({ playerPrompt: { selection, title:course.title+' · '+(course.classKind==='SMALL'?'小班课':'大团课')+' · '+Number((course.points/60).toFixed(2))+' 小时', players:eligible.map(p=>({...p,funding:course.classKind==='LARGE'&&p.annual?'大团课全年畅用':(course.classKind==='SMALL'?'小班课':'大团课')+'可约 '+Number((((course.classKind==='SMALL'?p.hours?.small.available:p.hours?.large.available)??0)/60).toFixed(2))+' 小时'})) } });
      this.syncTabOverlay();
    } else if (eligible.length) {
      await this.book(selection, eligible[0]);
    } else {
      this.promptRegistration(selection, family.available[0]?.id, family.players.some(row => row.kind === 'LINK' && row.status === 'PENDING'));
    }
  },
  pickBookingPlayer(event: WechatMiniprogram.TouchEvent) {
    const prompt = this.data.playerPrompt;
    const player = prompt?.players.find(row => row.id === event.currentTarget.dataset.id);
    if (!prompt || !player || this.data.booking) return;
    this.dismissQuote();
    void this.book(prompt.selection, player);
  },
  promptRegistration(selection: BookingSelection, playerId?: string, pendingLink = false) {
    const course = selection.type === 'GROUP' ? this.data.groups.flatMap(day => day.lessons).find(row => row.id === selection.classSessionId) : null;
    const startsAt = selection.type === 'PRIVATE' ? selection.startsAt : course?.startsAt;
    const endsAt = selection.type === 'PRIVATE' ? selection.endsAt : course?.endsAt;
    if (!startsAt || !endsAt) return;
    const coach = selection.type === 'PRIVATE' ? this.data.coaches.find(row => row.id === selection.coachId)?.name : course?.coachName;
    this.setData({ registrationPrompt: {
      selection, playerId, linkPending: pendingLink && !playerId, newPlayer: !playerId && !pendingLink, date: localTimestamp(startsAt).slice(0,10), title: course?.title ?? '一对一训练',
      when: datetime(startsAt) + '–' + time(endsAt) + (coach ? ' · ' + coachLabel(coach) : '')
    } });
    this.syncTabOverlay();
  },
  syncTabOverlay() {
    const tab = this.getTabBar();
    const modalOpen = Boolean(this.data.playerPrompt || this.data.detail || this.data.confirmation || this.data.registrationPrompt);
    if (tab && (tab.data as { modalOpen?: boolean }).modalOpen !== modalOpen) tab.setData({ modalOpen });
  },
  dismissQuote() {
    this.quoteSequence++;
    if (this.data.confirmation || this.data.playerPrompt) {
      this.setData({ confirmation: null, playerPrompt: null });
      this.syncTabOverlay();
    }
  },
  dismissRegistration() {
    if (this.data.registrationPrompt) {
      this.setData({ registrationPrompt: null });
      this.syncTabOverlay();
    }
  },
  openRegistration() {
    const course = this.data.registrationPrompt;
    if (!course) return;
    saveReminder(course);
    this.dismissRegistration();
    wx.navigateTo({ url: course.playerId ? '/pages/child/index?playerId=' + encodeURIComponent(course.playerId) : '/pages/family/index' });
  },
  async submitQuote() {
    const quote = this.data.confirmation;
    if (!quote || this.data.booking) return;
    const sequence = this.quoteSequence;
    const identity = wechatIdentity();
    this.setData({ booking: true });
    await requestOnSubmit(this);
    this.setData({ booking: false });
    if (identity !== wechatIdentity() || !this.visible || sequence !== this.quoteSequence) return;
    this.dismissQuote();
    await this.book(quote.selection, { id: quote.playerId, name: quote.playerName }, quote.revision);
  },
  async book(selection: BookingSelection, player: Pick<FamilyPlayer, 'id' | 'name'>, revision?: string) {
    if (this.data.booking) return;
    const sequence = ++this.quoteSequence;
    this.setData({ booking: true });
    const playerId = player.id;
    const storageKey = 'pending-booking:' + JSON.stringify([parentAccountId(),playerId,selection]);
    try {
      const stored = wx.getStorageSync<string | { requestKey: string; expectedRevision: string }>(storageKey);
      let pending = typeof stored === 'string' ? { requestKey: stored } : stored;
      if (!pending?.requestKey) {
        if (!revision) {
          const quote = await api<BookingQuote>('/api/bookings/quote', 'POST', selection, playerId);
          if (sequence === this.quoteSequence) {
            this.setData({ confirmation: {
              playerId, playerName: player.name,
              selection, revision: quote.revision, title: quote.title, when: datetime(quote.startsAt) + '–' + time(quote.endsAt),
              coach: coachLabel(quote.coachName), venue: quote.venue, annual:!!quote.annual,usingPass:quote.source==='PASS',funding: quote.source==='PASS' ? quote.hourYear+' 大团课年卡 · 全年畅用' :
                (quote.source==='SMALL'?'小班课':quote.hourYear+' 大团课')+' · 可约 '+Number(((quote.availableMinutes??0)/60).toFixed(2))+' 小时',
              insufficient:quote.availableMinutes!=null && quote.availableMinutes<quote.points,
              refund:quote.source==='PASS'?'':('按本课规则可退 '+Number((quote.refundPoints/60).toFixed(2))+' 小时。'), points: quote.points, refundPoints: quote.refundPoints
            } });
            this.syncTabOverlay();
          }
          return;
        }
        pending = { requestKey: Date.now() + '-' + Math.random().toString(36).slice(2), expectedRevision: revision };
        wx.setStorageSync(storageKey, pending);
      }
      const booking = await api<Booking>('/api/bookings', 'POST', { ...selection, ...pending }, playerId);
      wx.removeStorageSync(storageKey);
      wx.showToast({ title: booking.status === 'PENDING' ? '已提交，待确认' :
        booking.status === 'CONFIRMED' ? '预约已确认' : '预约已结束', icon: 'none' });
      await this.refresh();
    } catch (error) {
      if (error instanceof RequestError && error.status >= 400 && error.status < 500) {
        wx.removeStorageSync(storageKey);
      }
      if (error instanceof RequestError && ['CHILD_PROFILE_REQUIRED', 'REGISTRATION_REQUIRED'].includes(error.code)) {
        invalidateRead('/api/me/registration', playerId);
        invalidateRead(this.familyPath);
        if (sequence === this.quoteSequence) this.promptRegistration(selection, error.code === 'REGISTRATION_REQUIRED' ? playerId : undefined);
      } else {
        wx.showToast({ title: errorMessage(error), icon: 'none', duration: 2500 });
        if (error instanceof RequestError && (['FULL', 'SLOT_TAKEN', 'QUOTE_CHANGED'].includes(error.code) || (error.code === 'ALREADY_BOOKED' && this.approvedCount === 1))) {
          if (selection.type === 'GROUP') invalidateRead(this.schedulePath);
          else if (this.slotsPath) invalidateRead(this.slotsPath);
          await this.refresh();
        }
      }
    } finally {
      this.setData({ booking: false });
    }
  }
});
