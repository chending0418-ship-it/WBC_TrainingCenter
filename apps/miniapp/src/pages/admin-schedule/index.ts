import { adjacentWeek, goToAgendaDay, weekAgenda } from '../../lib/week-agenda';
import { coachLabel } from '../../lib/coach-avatar';
import { assignedCoachIds, changeClassCoaches, classCoachEditor } from '../../lib/class-coaches';
import { allowPage, hasFreshRead } from '../../lib/session';
import type { ClassDraft, ClassStatus, Coach, CoachHours, CourseType, ManagedLesson, ManagedTemplate } from '../../../../../packages/shared/contracts.js';
import { errorMessage } from '../../lib/client';
import { mondayOfWeek } from '../../lib/private-availability';
import { timeRange } from '../../lib/display';
import { confirmAction, dayOfWeek, minuteString, parseMinutes, staffApi, staffContext, staffWrite, weekdays } from '../../lib/staff';

type ClassRow = ManagedLesson & { timeLabel: string; coachLabel: string; names: string; editable: boolean };
type TemplateRow = ManagedTemplate & { timetable: string; coachLabel: string };
type WeeklyHours = { weekday: number; label: string; windows: CoachHours['windows']; summary: string };
type TypeOption = { id: string | null; label: string; maxStudents: number };
const untyped: TypeOption = { id: null, label: '未指定类型', maxStudents: 500 };

type Editor = ReturnType<typeof classCoachEditor> & {
  id: string; title: string; trainingPlan: string; venue: string; date: string; time: string; duration: string;
  capacity: string; classKind:'LARGE'|'SMALL'; points: string; status: ClassStatus; typeIndex: number; repeat: boolean;
  template?: ManagedTemplate;
};
let request = 0;

Page({
  data: {
    kindLabels:['大团课','小班课'],
    authorized: false,
    mode: 'classes',
    date: '', today: '', lastDate: '', dayLabel: '',
    loading: true, loadError: '', saveError: '', busy: false,
    coaches: [] as Coach[], coachIndex: 0,
    groups: [] as ReturnType<typeof weekAgenda<ClassRow>>['groups'],
    dates: [] as ReturnType<typeof weekAgenda>['dates'], total: 0, weekLabel: '', hasPrevious: false, hasNext: false, expandedId: '',
    templates: [] as TemplateRow[],
    typeOptions: [untyped] as TypeOption[],
    editor: null as Editor | null, days: weekdays.map((label, index) => ({ label, index, active: false })),
    weeklyHours: [] as WeeklyHours[], editingWeekday: -1,
    windows: [] as { key: number; start: string; end: string }[],
    exceptions: [] as (CoachHours['exceptions'][number] & { label: string })[],
    blocking: false, blockStart: '', blockEnd: '', blockReason: ''
  },
  activeTypes: [untyped] as TypeOption[],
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
      const [{ today, lastDate, coaches }, types] = await Promise.all([
        staffContext(), staffApi<CourseType[]>('/course-types')
      ]);
      const options = types.map(type => ({ ...type, label: type.name + ' · 1 对 ' + type.maxStudents }));
      const coachIndex = 0;
      this.activeTypes = [untyped, ...options];
      this.setData({ today, lastDate, coaches, coachIndex, date: this.data.date || today, typeOptions: this.activeTypes });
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
    const path=mode==='classes'?'/schedule?date='+mondayOfWeek(date)+'&view=week':'/class-templates';
    this.setData({ loading: Boolean(path && path !== this.shownPath && !hasFreshRead('/api/admin' + path)), loadError: '', dayLabel: weekdays[dayOfWeek(date)] });
    try {
      if (mode === 'classes') {
        const classes = await staffApi<ManagedLesson[]>(path);
        const now = new Date().toISOString();
        if (current !== request) return;
        const byDate = new Map<string, ClassRow[]>();
        for (const row of classes) {
          const day = byDate.get(row.date) ?? [];
          day.push({ ...row, timeLabel: timeRange(row.startsAt, row.endsAt), coachLabel: coachLabel(row.coachName),
            editable: row.startsAt > now,
            names: row.type === 'PRIVATE' ? row.childName : row.attendees.map(attendee => attendee.childName).join('、') });
          byDate.set(row.date, day);
        }
        this.setData(weekAgenda(date, this.data.today, this.data.lastDate, byDate));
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
      if (current === request) this.setData({ loading: false });
    }
  },
  changeMode(event: WechatMiniprogram.TouchEvent) {
    const mode = String(event.currentTarget.dataset.mode);
    if (this.data.busy || this.data.mode === mode) return;
    this.setData({ mode, saveError: '', blocking: false, editingWeekday: -1 });
    void this.refresh();
  },
  changeWeek(event: WechatMiniprogram.TouchEvent) {
    const { date, today, lastDate, busy } = this.data;
    if (busy || !date) return;
    const next = adjacentWeek(date, Number(event.currentTarget.dataset.step), today, lastDate);
    if (!next) return;
    this.setData({ date: next, expandedId: '', saveError: '' });
    void this.refresh();
  },
  jumpDay(event: WechatMiniprogram.TouchEvent) {
    const day = this.data.dates.find(item => item.date === event.currentTarget.dataset.date);
    if (!day || day.outside || this.data.busy) return;
    if (day.date >= this.data.today) this.setData({ date: day.date });
    goToAgendaDay(day.date, day.count, '暂无课程');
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
  editTypeOptions(row: { courseTypeId?: string | null; courseTypeName: string | null; courseTypeMaxStudents: number | null }) {
    if (!row.courseTypeId || this.activeTypes.some(type => type.id === row.courseTypeId)) return this.activeTypes;
    return [...this.activeTypes, { id: row.courseTypeId, label: row.courseTypeName + '（排课时）', maxStudents: row.courseTypeMaxStudents! }];
  },
  newClass() {
    const repeat = this.data.mode === 'templates';
    this.setData({
      typeOptions: this.activeTypes,
      editor: { id: '', title: '', trainingPlan: '', venue: '训练室 A', date: repeat ? this.data.today : this.data.date,
        time: '17:30', duration: '60', capacity: '6', classKind:'LARGE', points: '40',
        status: 'PUBLISHED', ...classCoachEditor(this.data.coaches), typeIndex: 0, repeat },
      days: weekdays.map((label, index) => ({ label, index, active: false })), saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  editTemplate(event: WechatMiniprogram.TouchEvent) {
    const row = this.data.templates.find(item => item.id === event.currentTarget.dataset.id);
    if (!row) return;
    const typeOptions = this.editTypeOptions(row);
    this.setData({ typeOptions,
      editor: { id: row.id, template: row, title: row.title, trainingPlan: row.trainingPlan, venue: row.venue, date: row.date,
        time: row.startMinutes.map(minuteString).join('，'), duration: String(row.duration), capacity: String(row.capacity),
        classKind:row.classKind??'LARGE', points: String(row.points), status: 'PUBLISHED', repeat: true,
        ...classCoachEditor(this.data.coaches, row),
        typeIndex: Math.max(0, typeOptions.findIndex(type => type.id === row.courseTypeId)) },
      days: weekdays.map((label, index) => ({ label, index, active: row.weekdays.includes(index) })), saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  async toggleTemplate(event: WechatMiniprogram.TouchEvent) {
    const row = this.data.templates.find(item => item.id === event.currentTarget.dataset.id);
    if (!row || this.data.busy) return;
    const action = row.enabled ? '停用模板' : '启用模板';
    this.setData({ busy: true, saveError: '' });
    try {
      if (!await confirmAction(action + '？', row.enabled ? '移除未来未被预约的自动班次。已预约和单独调整的班次保留。' :
        '从未来日期开始生成班次。', action)) return;
      await staffWrite('/class-templates/' + row.id, { ...row, coachIds: assignedCoachIds(row), enabled: !row.enabled }, undefined, 'PUT');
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
    if (!row) return;
    const typeOptions = this.editTypeOptions(row);
    this.setData({ typeOptions,
      editor: { id: row.id, title: row.title, trainingPlan: row.trainingPlan, venue: row.venue, date: row.date,
        time: minuteString(row.startMinute), duration: String(row.duration), capacity: String(row.capacity),
        classKind:row.classKind??'LARGE', points: String(row.points), status: row.status,
        ...classCoachEditor(this.data.coaches, row),
        typeIndex: Math.max(0, typeOptions.findIndex(type => type.id === row.courseTypeId)), repeat: false }, saveError: ''
    });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  closeEditor() {
    if (!this.data.busy) this.setData({ editor: null, saveError: '' });
  },
  changeClassField(event: WechatMiniprogram.Input) {
    this.setData({ ['editor.' + event.currentTarget.dataset.field]: event.detail.value, saveError: '' });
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
  changeCourseType(event: WechatMiniprogram.PickerChange) {
    const typeIndex = Number(event.detail.value);
    const type = this.data.typeOptions[typeIndex];
    if (!type || !this.data.editor || typeIndex === this.data.editor.typeIndex) return;
    this.setData({
      'editor.typeIndex': typeIndex,
      'editor.capacity': type.id ? String(type.maxStudents) : this.data.editor.capacity,
      saveError: ''
    });
  },
  changeRepeat(event: WechatMiniprogram.SwitchChange) {
    this.setData({ 'editor.repeat': event.detail.value, saveError: '' });
  },
  toggleDay(event: WechatMiniprogram.TouchEvent) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ ['days[' + index + '].active']: !this.data.days[index].active });
  },
  async saveClass() {
    const editor = this.data.editor;
    if (this.data.busy || !editor) return;
    this.setData({ busy: true, saveError: '' });
    try {
      const [coachId] = editor.coachIds;
      if (!coachId) throw new Error('请至少选择一位团课教练。');
      const published = editor.template ? editor.template.enabled : editor.status === 'PUBLISHED';
      if (published && editor.coachOptions.some(option => option.selected && !option.enabled)) {
        throw new Error('请移除或更换已停用的教练。');
      }
      const type = this.data.typeOptions[editor.typeIndex];
      const capacity = Number(editor.capacity);
      const maxCapacity = Math.min(500, type.maxStudents * editor.coachIds.length);
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > maxCapacity) {
        throw new Error('当前班次容量须为 1 至 ' + maxCapacity + ' 人。');
      }
      const days = this.data.days.filter(day => day.active).map(day => day.index);
      const startMinutes = editor.time.trim().split(/[、,，\s]+/).filter(Boolean).map(parseMinutes);
      if (!editor.title.trim() || !editor.venue.trim() || !startMinutes.length ||
          (editor.repeat ? !days.length : startMinutes.length !== 1)) {
        throw new Error('请填写课程、训练场地、教练和有效时段。周期排课需要选择星期。');
      }
      const draft: ClassDraft = {
        courseTypeId: type.id,
        title: editor.title, trainingPlan: editor.trainingPlan, venue: editor.venue, coachId, coachIds: editor.coachIds, date: editor.date, startMinute: startMinutes[0],
        duration: Number(editor.duration), capacity,classKind:editor.classKind, points: Number(editor.duration)
      };
      let message = '班次已保存';
      if (editor.template) {
        await staffWrite('/class-templates/' + editor.id, { ...draft, startMinutes, weekdays: days, enabled: editor.template.enabled },
          undefined, 'PUT');
        message = '周期模板已保存';
      } else if (editor.id) {
        await staffApi('/class-sessions/' + editor.id, 'PUT', { ...draft, status: editor.status });
      } else {
        const result = await staffWrite<{ count: number }>('/classes', { ...draft, startMinutes, weekdays: editor.repeat ? days : [] });
        message = '已排 ' + result.count + ' 个班次';
      }
      this.setData({ editor: null, date: editor.date < this.data.today ? this.data.today : editor.date });
      await this.refresh();
      wx.showToast({ title: message, icon: 'none' });
    } catch (error) {
      this.setData({ saveError: error instanceof Error ? error.message : errorMessage(error) });
    } finally {
      this.setData({ busy: false });
    }
  },
  async deleteLesson(event: WechatMiniprogram.TouchEvent) {
    const id = String(event.currentTarget.dataset.id);
    const row = this.data.groups.flatMap(day => day.lessons).find(item => item.id === id);
    if (this.data.busy || !row) return;
    const bookedCount = row.type === 'PRIVATE' ? 1 : row.bookedCount;
    this.setData({ busy: true, saveError: '' });
    try {
      const message = row.title + ' · ' + row.date + ' ' + row.timeLabel + '。将取消 ' + bookedCount + ' 笔预约，已占课时全部释放。';
      if (!await confirmAction('删除这节课？', message, '删除课程')) return;
      await staffApi('/schedule/' + row.type + '/' + row.id, 'DELETE', { startsAt: row.startsAt, bookedCount });
      wx.showToast({ title: '课程已删除', icon: 'none' });
      this.setData({ expandedId: '' });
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
    if (this.data.busy || !row) return;
    const closing = row.status === 'PUBLISHED';
    this.setData({ busy: true, saveError: '' });
    try {
      if (!await confirmAction(closing ? '停开此班次？' : '恢复此班次？', row.title + ' · ' + row.timeLabel+(closing?'。将取消 '+row.bookedCount+' 笔预约并释放全部占用课时。':''), '确认')) return;
      const { title, venue, coachId, date, startMinute, duration, capacity, points } = row;
      await staffApi('/class-sessions/' + row.id, 'PUT', {
        title, venue, coachId, coachIds: assignedCoachIds(row), date, startMinute, duration, capacity, points, classKind:row.classKind, expectedBookedCount:closing?row.bookedCount:undefined,status: closing ? 'CLOSED' : 'PUBLISHED'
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
