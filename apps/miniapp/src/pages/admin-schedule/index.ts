import { adjacentWeek, adminWeekPath, agendaSummary, goToAgendaDay, weekAgenda } from '../../lib/week-agenda';
import { coachLabel } from '../../lib/coach-avatar';
import { assignedCoachIds, changeClassCoaches, classCoachEditor } from '../../lib/class-coaches';
import { allowPage, hasFreshRead, invalidateRead } from '../../lib/session';
import type { AdminAgendaItem, CreatedClasses, ClassDraft, ClassStatus, Coach, CoachHours, ManagedTemplate } from '../../../../../packages/shared/contracts.js';
import { errorMessage } from '../../lib/client';
import { addDays } from '../../lib/private-availability';
import { datetime, localTimestamp, timeRange } from '../../lib/display';
import { confirmAction, dayOfWeek, minuteString, parseMinutes, staffApi, staffContext, staffWrite, weekdays } from '../../lib/staff';

type ClassRow = AdminAgendaItem & { timeLabel: string; coachLabel: string; names: string; editable: boolean };
type TemplateRow = ManagedTemplate & { timetable: string; coachLabel: string };
type WeeklyHours = { weekday: number; label: string; windows: CoachHours['windows']; summary: string };

type Editor = ReturnType<typeof classCoachEditor> & {
  id: string; title: string; trainingPlan: string; venue: string; date: string; time: string; extraTimes: string[];
  capacity: string; classKind:'LARGE'|'SMALL'; feeHours: string; status: ClassStatus; endTime: string; feeEdited: boolean; repeat: boolean;
  template?: ManagedTemplate;
};
let request = 0;

Page({
  data: {
    kindLabels:['大团队训练','精品小团课'],
    authorized: false,
    mode: 'classes',
    saved: [] as { id: string; label: string }[],
    // Viewing internal training is independent of the 30-day booking window for new classes.
    date: '', today: '', lastDate: '', agendaEnd: '2999-12-31', dayLabel: '', agendaSummary: '',
    loading: true, loadError: '', saveError: '', busy: false,
    coaches: [] as Coach[], coachIndex: 0,
    groups: [] as ReturnType<typeof weekAgenda<ClassRow>>['groups'],
    dates: [] as ReturnType<typeof weekAgenda>['dates'], total: 0, weekLabel: '', hasPrevious: false, hasNext: false, expandedId: '',
    templates: [] as TemplateRow[],
    editor: null as Editor | null, days: weekdays.map((label, index) => ({ label, index, active: false })),
    weeklyHours: [] as WeeklyHours[], editingWeekday: -1,
    windows: [] as { key: number; start: string; end: string }[],
    exceptions: [] as (CoachHours['exceptions'][number] & { label: string })[],
    blocking: false, blockStart: '', blockEnd: '', blockReason: ''
  },
  focusDate: '',
  onLoad(options) {
    if (options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date)) {
      this.setData({ date: options.date, expandedId: options.id || '' });
      if (options.id) this.focusDate = options.date;
    }
  },
  async onPullDownRefresh() {
    try {
      const { authorized, editor, loading, busy, mode, date } = this.data;
      if (!authorized || editor || loading || busy) return;
      invalidateRead('/api/admin' + (mode === 'classes' ? adminWeekPath(date) : '/class-templates'));
      await this.load();
    } finally {
      wx.stopPullDownRefresh();
    }
  },
  onShow() {
    const authorized = allowPage('ADMIN');
    const firstShow = !this.data.authorized;
    this.setData({ authorized });
    if (authorized && (firstShow || !this.data.editor)) {
      void this.load();
    }
  },
  async load() {
    this.setData({ loading: true, loadError: '' });
    try {
      const { today, lastDate, coaches } = await staffContext();
      this.setData({ today, lastDate, coaches, date: this.data.date || today });
      await this.refresh();
    } catch (error) {
      this.setData({ loading: false, loadError: errorMessage(error) });
    }
  },
  shownPath: '',
  async refresh() {
    const current = ++request;
    const {date,mode}=this.data;
    if(!date)return;
    const path = mode === 'classes' ? adminWeekPath(date) : '/class-templates';
    this.setData({ loading: Boolean(path && path !== this.shownPath && !hasFreshRead('/api/admin' + path)), loadError: '', dayLabel: weekdays[dayOfWeek(date)] });
    try {
      if (mode === 'classes') {
        const classes = await staffApi<AdminAgendaItem[]>(path);
        const now = new Date().toISOString();
        if (current !== request) return;
        const byDate = new Map<string, ClassRow[]>();
        for (const row of classes) {
          const day = byDate.get(row.date) ?? [];
          day.push({ ...row, timeLabel: timeRange(row.startsAt, row.endsAt), coachLabel: coachLabel(row.coachName),
            editable: row.type !== 'INTERNAL' && row.startsAt > now,
            names: row.type === 'PRIVATE' ? row.childName : row.type === 'GROUP' ? row.attendees.map(attendee => attendee.childName).join('、') : '' });
          byDate.set(row.date, day);
        }
        const week = weekAgenda(date, this.data.today, this.data.agendaEnd, byDate, true);
        const internal = classes.filter(row => row.type === 'INTERNAL').length;
        const dates = week.dates.map(day => {
          const periods = byDate.get(day.date)?.filter(row => row.type === 'INTERNAL').length ?? 0;
          return periods ? { ...day, summary: agendaSummary(day.count - periods, periods) } : day;
        });
        this.setData({ ...week, dates, agendaSummary: internal ? agendaSummary(week.total - internal, internal) : '' });
      } else if (mode === 'templates') {
        const templates = await staffApi<ManagedTemplate[]>(path);
        if (current === request) this.setData({ templates: templates.map(template => ({
          ...template, coachLabel: coachLabel(template.coachName), timetable: template.weekdays.map(day => weekdays[day]).join('、') + ' · ' +
            template.startMinutes.map(minuteString).join('、')
        })) });
      }
      if (current === request) this.shownPath = path;
    } catch (error) {
      if (current === request) this.setData({ loadError: errorMessage(error) });
    } finally {
      if (current === request) {
        const focus = this.focusDate;
        this.focusDate = '';
        this.setData({ loading: false }, () => {
          if (focus && !this.data.loadError && current === request) wx.pageScrollTo({ selector: '#agenda-' + focus, duration: 0 });
        });
      }
    }
  },
  changeMode(event: WechatMiniprogram.TouchEvent) {
    const mode = String(event.currentTarget.dataset.mode);
    if (this.data.busy || this.data.mode === mode) return;
    this.setData({ mode, saved: [], saveError: '', blocking: false, editingWeekday: -1 });
    void this.refresh();
  },
  changeWeek(event: WechatMiniprogram.TouchEvent) {
    const { date, today, agendaEnd, busy } = this.data;
    if (busy || !date) return;
    const next = adjacentWeek(date, Number(event.currentTarget.dataset.step), today, agendaEnd);
    if (!next) return;
    this.setData({ date: next, saved: [], expandedId: '', saveError: '' });
    void this.refresh();
  },
  jumpDay(event: WechatMiniprogram.TouchEvent) {
    const day = this.data.dates.find(item => item.date === event.currentTarget.dataset.date);
    if (!day || day.outside || this.data.busy) return;
    this.setData({ date: day.date });
    goToAgendaDay(day.date, day.count, '暂无安排');
  },
  toggleDetails(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id);
    if (!this.data.busy) this.setData({ expandedId: this.data.expandedId === id ? '' : id });
  },
  findClass(id: string) {
    const row = this.data.groups.flatMap(day => day.lessons).find(item => item.id === id);
    return row?.type === 'GROUP' ? row : undefined;
  },
  changeDate(event: WechatMiniprogram.PickerChange) {
    if (this.data.date === String(event.detail.value)) return;
    this.setData({ date: String(event.detail.value), expandedId: '', saveError: '', blocking: false, editingWeekday: -1 });
    void this.refresh();
  },
  changeHoursCoach(event: WechatMiniprogram.PickerChange) {
    if (this.data.coachIndex === Number(event.detail.value)) return;
    this.setData({ coachIndex: Number(event.detail.value), saveError: '', blocking: false, editingWeekday: -1 });
    void this.refresh();
  },
  newClass() {
    const repeat = this.data.mode === 'templates';
    this.setData({
      editor: { id: '', title: '', trainingPlan: '', venue: '训练室 A', date: repeat || this.data.date < this.data.today || this.data.date > this.data.lastDate ? this.data.today : this.data.date,
        time: '17:30', extraTimes: [], capacity: '6', classKind:'LARGE', feeHours: '1', endTime:'18:30', feeEdited:false,
        status: 'PUBLISHED', ...classCoachEditor(this.data.coaches), repeat },
      days: weekdays.map((label, index) => ({ label, index, active: false })), saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  editTemplate(event: WechatMiniprogram.TouchEvent) {
    const row = this.data.templates.find(item => item.id === event.currentTarget.dataset.id);
    if (!row) return;
    this.setData({
      editor: { id: row.id, template: row, title: row.title, trainingPlan: row.trainingPlan, venue: row.venue, date: row.date,
        time: minuteString(row.startMinute), extraTimes: row.startMinutes.slice(1).map(minuteString), capacity: String(row.capacity),
        classKind:row.classKind??'LARGE', feeHours: String(row.points/60), endTime: minuteString((row.startMinute + row.duration)%1440), feeEdited:row.points !== Math.max(30,row.duration), status: 'PUBLISHED', repeat: true,
        ...classCoachEditor(this.data.coaches, row) },
      days: weekdays.map((label, index) => ({ label, index, active: row.weekdays.includes(index) })), saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  async toggleTemplate(event: WechatMiniprogram.TouchEvent) {
    const row = this.data.templates.find(item => item.id === event.currentTarget.dataset.id);
    if (!row || this.data.busy) return;
    const action = row.enabled ? '停用模板' : '启用模板';
    this.setData({ busy: true, saveError: '', saved: [] });
    try {
      if (!await confirmAction(action + '？', row.enabled ? '移除未来未被预约的自动班次。已预约和单独调整的班次保留。' :
        '从未来日期开始生成班次。', action)) return;
      await staffWrite('/class-templates/' + row.id, { ...row, chargeMinutes:row.points, courseTypeId:null, coachIds: assignedCoachIds(row), enabled: !row.enabled }, undefined, 'PUT');
      await this.refresh();
      wx.showToast({ title: row.enabled ? '模板已停用' : '模板已启用', icon: 'none' });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  },
  editClass(event: WechatMiniprogram.TouchEvent) {
    const row = this.findClass(String(event.currentTarget.dataset.id));
    if (!row || this.data.busy) return;
    const copy = event.currentTarget.dataset.action === 'copy';
    if (copy !== (Date.parse(row.startsAt) <= Date.now())) { void this.refresh(); return; }
    this.setData({
      days: weekdays.map((label, index) => ({ label, index, active: false })),
      editor: { id: copy ? '' : row.id, title: row.title, trainingPlan: row.trainingPlan, venue: row.venue, date: copy ? addDays(this.data.today, 1) : row.date,
        time: minuteString(row.startMinute), extraTimes: [], capacity: String(row.capacity),
        classKind:row.classKind??'LARGE', feeHours: String(row.points/60), endTime: minuteString((row.startMinute + row.duration)%1440), feeEdited:row.points !== Math.max(30,row.duration), status: copy ? 'PUBLISHED' : row.status,
        ...classCoachEditor(this.data.coaches, row), repeat: false }, saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  closeEditor() {
    if (!this.data.busy) this.setData({ editor: null, saveError: '' });
  },
  changeClassField(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
    if (!this.data.editor || this.data.busy) return;
    const field = String(event.currentTarget.dataset.field);
    this.setData({ ['editor.' + field]: String(event.detail.value), saveError: '' });
    const editor = this.data.editor;
    if (field === 'feeHours') this.setData({ 'editor.feeEdited': Boolean(event.detail.value) });
    if ((field === 'time' || field === 'endTime') && !editor.feeEdited) {
      const minutes = (parseMinutes(editor.endTime) || 1440) - parseMinutes(editor.time);
      if (minutes > 0) this.setData({ 'editor.feeHours': String(Math.max(30,minutes)/60) });
    }
  },
  selectExtraTime(event: WechatMiniprogram.PickerChange) {
    const editor = this.data.editor;
    if (!editor?.repeat || this.data.busy) return;
    const times = editor.extraTimes.slice();
    const index = Number(event.currentTarget.dataset.index ?? times.length);
    if (index >= 5) return;
    const time = String(event.detail.value);
    if (times.some((other, i) => i !== index && other === time)) {
      wx.showToast({ title: '同一天的开课时间不能重复', icon: 'none' });
      return;
    }
    times[index] = time;
    this.setData({ 'editor.extraTimes': times, saveError: '' });
  },
  removeExtraTime(event: WechatMiniprogram.TouchEvent) {
    const editor = this.data.editor;
    if (!editor?.repeat || this.data.busy) return;
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ 'editor.extraTimes': editor.extraTimes.filter((_, i) => i !== index), saveError: '' });
  },
  changeClassDate(event: WechatMiniprogram.PickerChange) {
    this.setData({ 'editor.date': String(event.detail.value) });
  },
  toggleCoachPicker() {
    const editor = this.data.editor;
    if (editor && !this.data.busy) this.setData({ 'editor.coachPickerOpen': !editor.coachPickerOpen });
  },
  changeClassCoaches(event: WechatMiniprogram.CheckboxGroupChange) {
    const editor = this.data.editor;
    if (!editor || this.data.busy) return;
    this.setData({ editor: { ...editor, ...changeClassCoaches(editor, event.detail.value) }, saveError: '' });
  },
  changeRepeat(event: WechatMiniprogram.SwitchChange) {
    this.setData({ 'editor.repeat': event.detail.value, saveError: '' });
  },
  toggleDay(event: WechatMiniprogram.TouchEvent) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ ['days[' + index + '].active']: !this.data.days[index].active });
  },
  chooseShare(event: WechatMiniprogram.PickerChange) {
    const row = this.data.saved[Number(event.detail.value)];
    if (row && !this.data.busy) this.preview(row.id);
  },
  shareClass(event: WechatMiniprogram.TouchEvent) {
    if (!this.data.busy) this.preview(String(event.currentTarget.dataset.id));
  },
  preview(id: string) {
    if (!allowPage('ADMIN')) return;
    this.setData({ saved: [] });
    wx.navigateTo({ url: '/pages/admin-share/index?id=' + encodeURIComponent(id) });
  },
  async saveClass() {
    const editor = this.data.editor;
    if (this.data.busy || !editor) return;
    this.setData({ busy: true, saveError: '', saved: [] });
    try {
      const [coachId] = editor.coachIds;
      if (!coachId) throw new Error('请至少选择一位课程教练。');
      const published = editor.template ? editor.template.enabled : editor.status === 'PUBLISHED';
      if (published && editor.coachOptions.some(option => option.selected && !option.enabled)) {
        throw new Error('请移除或更换已停用的教练。');
      }
      const capacity = Number(editor.capacity);
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 500) {
        throw new Error('当前班次容量须为 1 至 500 人。');
      }
      const days = this.data.days.filter(day => day.active).map(day => day.index);
      const startMinutes = [editor.time, ...(editor.repeat ? editor.extraTimes : [])].map(parseMinutes);
      if (!editor.title.trim() || !editor.venue.trim() || (editor.repeat && !days.length)) {
        throw new Error('请填写课程、训练场地、教练和有效时段。周期排课需要选择星期。');
      }
      const duration = (parseMinutes(editor.endTime) || 1440) - startMinutes[0];
      if (duration <= 0 || duration > 720) throw Error('结束时间须晚于开始时间，课程最长 12 小时');
      if (new Set(startMinutes).size !== startMinutes.length) throw Error('同一天的开课时间不能重复');
      if (startMinutes.some(time => time + duration > 1440)) throw Error('每个时段须在当天结束');
      const chargeMinutes = Math.round(Number(editor.feeHours) * 60);
      if (chargeMinutes < 30 || !Number.isSafeInteger(chargeMinutes) || Math.abs(Number(editor.feeHours)*60-chargeMinutes)>0.00001)
        throw Error('课时费用至少 0.5 小时，须能换算为整分钟');
      const draft: ClassDraft = {
        courseTypeId: null, chargeMinutes,
        title: editor.title, trainingPlan: editor.trainingPlan, venue: editor.venue, coachId, coachIds: editor.coachIds, date: editor.date, startMinute: startMinutes[0],
        duration, capacity,classKind:editor.classKind, points: chargeMinutes
      };
      let message = '班次已保存';
      let date = editor.date < this.data.today ? this.data.today : editor.date;
      let saved: { id: string; label: string }[] = [];
      if (editor.template) {
        await staffWrite('/class-templates/' + editor.id, { ...draft, startMinutes, weekdays: days, enabled: editor.template.enabled },
          undefined, 'PUT');
        message = '周期模板已保存';
      } else if (editor.id) {
        await staffApi('/class-sessions/' + editor.id, 'PUT', { ...draft, status: editor.status });
      } else {
        const result = await staffWrite<CreatedClasses>('/classes', { ...draft, startMinutes, weekdays: editor.repeat ? days : [] });
        message = '已排 ' + result.count + ' 个班次';
        const rows = result.created ?? [];
        saved = rows.map(row => ({ id: row.id, label: datetime(row.startsAt) + ' · ' + editor.title }));
        if (rows.length) date = localTimestamp(rows[0].startsAt).slice(0, 10);
      }
      this.setData({ editor: null, date, mode: saved.length ? 'classes' : this.data.mode, saved, expandedId: saved.length === 1 ? saved[0].id : '' });
      await this.refresh();
      if (!saved.length) wx.showToast({ title: message, icon: 'none' });
      else wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    } catch (error) {
      this.setData({ saveError: error instanceof Error ? error.message : errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  },
  async cancelTraining(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || !allowPage('ADMIN')) return;
    const row = this.data.groups.flatMap(day => day.lessons).find(item => item.id === event.currentTarget.dataset.id);
    if (row?.type !== 'INTERNAL') return;
    this.setData({ busy: true, saveError: '' });
    try {
      const message = row.date + '「' + row.title + '」的全部 ' + row.periodCount +
        ' 个时段将从管理员和相关教练的日程中移除。已保存的通知及历史版本都会保留。';
      if (!await confirmAction('取消整份通知的日程？', message, '全部移出')) return;
      await staffApi('/internal-trainings/' + encodeURIComponent(row.noticeId) + '/cancel', 'POST', { revision: row.revision });
      this.setData({ expandedId: '' });
      await this.refresh();
      wx.showToast({ title: '已取消全部时段', icon: 'none' });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
      await this.refresh();
    } finally {
      this.setData({ busy: false });
    }
  },
  async deleteLesson(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id);
    const row = this.data.groups.flatMap(day => day.lessons).find(item => item.id === id);
    if (this.data.busy || !row || row.type === 'INTERNAL' || Date.parse(row.startsAt) <= Date.now()) return;
    const bookedCount = row.type === 'PRIVATE' ? 1 : row.bookedCount;
    this.setData({ busy: true, saveError: '', saved: [] });
    try {
      const message = row.title + ' · ' + row.date + ' ' + row.timeLabel + '。将取消 ' + bookedCount + ' 笔预约，已占课时全部释放。';
      if (!await confirmAction('删除这节课？', message, '删除课程')) return;
      await staffApi('/schedule/' + row.type + '/' + row.id, 'DELETE', { startsAt: row.startsAt, bookedCount });
      wx.showToast({ title: '课程已删除', icon: 'none' });
      this.setData({ expandedId: '', saved: [] });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
      await this.refresh();
    }
  },
  chooseKind(e:WechatMiniprogram.PickerChange){ this.setData({'editor.classKind':Number(e.detail.value)===1?'SMALL':'LARGE'}); },
  async toggleClass(event: WechatMiniprogram.TouchEvent) {
    const row = this.findClass(String(event.currentTarget.dataset.id));
    if (this.data.busy || !row || Date.parse(row.startsAt) <= Date.now()) return;
    const closing = row.status === 'PUBLISHED';
    this.setData({ busy: true, saveError: '', saved: [] });
    try {
      if (!await confirmAction(closing ? '停开此班次？' : '恢复此班次？', row.title + ' · ' + row.timeLabel+(closing?'。将取消 '+row.bookedCount+' 笔预约并释放全部占用课时。':''), '确认')) return;
      const { title, venue, coachId, date, startMinute, duration, capacity, points } = row;
      await staffApi('/class-sessions/' + row.id, 'PUT', {
        title, venue, coachId, coachIds: assignedCoachIds(row), date, startMinute, duration, capacity, points, chargeMinutes:points, courseTypeId:null, classKind:row.classKind, expectedBookedCount:closing?row.bookedCount:undefined,status: closing ? 'CLOSED' : 'PUBLISHED'
      });
      await this.refresh();
      wx.showToast({ title: closing ? '班次已停开' : '班次已恢复', icon: 'none' });
    } catch (error) {
      this.setData({ saveError: errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  }
});
