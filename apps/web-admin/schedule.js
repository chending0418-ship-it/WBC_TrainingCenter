import { annualBadge, addDays, box, buttons, coach, confirmAction, details, field, filter, href, hours, html, link, monthDay,
  select, submit, table, title, weekday, weekdays, mondayOfWeek, weekSchedule } from './ui.js';

export function kindTag(row) {
  if (row.type === 'INTERNAL') return html`<span class="kind-tag internal-tag">内部训练</span>`;
  return html`<span class="kind-tag">${row.classKind === 'SMALL' ? '精品小团课' : '大团队训练'}</span>`;
}

export function weeklyAgenda(classes) {
  const rows = classes.filter(row => row.type === 'INTERNAL' || row.type === 'PRIVATE' || row.bookable);
  const groups = rows.filter(row => row.type === 'GROUP');
  const periods = rows.filter(row => row.type === 'INTERNAL').length;
  const courses = rows.length - periods;
  const total = [courses && courses + ' 节课', periods && '内部训练 ' + periods + ' 个时段'].filter(Boolean).join(' · ');
  return { rows, groups, total };
}

function feeLabel(row) {
  return '课时费用：' + Number((row.points / 60).toFixed(2)) + ' 小时';
}

function assignedCoaches(row) {
  return row.coachIds?.length ? row.coachIds : [row.coachId];
}

function showsClosed(row) {
  return Date.parse(row.startsAt) <= Date.now() ? row.status === 'CLOSED' : !row.bookable;
}

export function classTable(classes, editDate, showDate = false) {
  return table([...(showDate ? ['日期'] : []), '时段', '课程', '教练', '训练场地', '已占 / 容量', '已确认队员', ...(editDate ? ['操作'] : [])], classes.map(row => {
    const label = coach(row.coachName);
    const date = showDate ? [monthDay(row.date) + ' ' + weekdays[weekday(row.date)]] : [];
    if (row.type === 'INTERNAL') {
      const view = html`<button type="button" class="txt" data-internal-training="${row.id}">查看详情</button>`;
      return [...date, hours(row), html`${kindTag(row)} ${row.title} ${editDate ? '' : view}`,
        label, row.venue, '—', '—', ...(editDate ? [view] : [])];
    }
    const privateLesson = row.type === 'PRIVATE';
    const editable = !privateLesson && editDate && Date.parse(row.startsAt) > Date.now();
    const cell = editable ? html`${label} ${link('编辑班次', 'classCoaches', { date: editDate, id: row.id })}` : label;
    const names = privateLesson ? row.childName : row.attendees.map(person => html`<span>${person.childName}${annualBadge(person.annual)} </span>`);
    const past = Date.parse(row.startsAt) <= Date.now();
    const name = row.title + (!privateLesson && showsClosed(row) ? '（已停开）' : '');
    const course = past ? html`${name}<details><summary>详情</summary>
      ${details([['训练计划', row.trainingPlan || '未填写'], ['已确认队员', names?.length ? names : '暂无']])}
      ${!privateLesson ? link('再来一课', 'newClass', { date: row.date, copy: row.id }, 'wb outline') : ''}</details>` : row.trainingPlan ? html`${name}<details><summary>训练计划</summary><div class="plan-text">${row.trainingPlan}</div></details>` : name;
    return [...date, hours(row), html`${kindTag(row)} ${course}${editDate && !privateLesson ? html`<small class="entry-note">${feeLabel(row)}</small>` : ''}`, cell, row.venue,
      privateLesson ? '1 / 1' : row.bookedCount + ' / ' + row.capacity, names?.length ? names : '暂无已确认队员', ...(editDate ? [html`<div class="conversion-actions">
        ${row.type === 'GROUP' ? html`<button type="button" class="txt" data-training-notice="${row.id}">生成训练通知</button>` : ''}
        ${!privateLesson && row.status==='PUBLISHED' && row.bookedCount ? link('转换课型','conversion',{id:row.id,date:row.date}) : ''}
        ${!past ? html`<button type="button" class="txt" data-delete="${row.id}">删除课程</button>` : privateLesson ? '—' : ''}
      </div>`] : [])];
  }), '当天暂无课程');
}

export function bindAgenda(ctx, root, rows, date, coaches) {
  let library, loading = false;
  async function open(action) {
    if (loading || !ctx.active() || root.querySelector('dialog[open]')) return;
    loading = true;
    try {
      const { manualLibrary } = await import('./manual-library.js');
      if (!ctx.active() || root.querySelector('dialog[open]')) return;
      library ??= manualLibrary(ctx, root, date, coaches);
      action(library);
    } catch { ctx.notice('通知编辑器加载失败，请刷新后重试。'); }
    finally { loading = false; }
  }
  const manual = root.querySelector('[data-manual-notice]');
  if (manual) {
    manual.onclick = () => open(lib => lib.create());
    root.querySelector('[data-saved-notices]').onclick = () => open(lib => lib.browse());
  }
  for (const button of root.querySelectorAll('[data-internal-training]')) {
    button.onclick = () => open(lib => {
      const selected = rows.find(row => row.type === 'INTERNAL' && row.id === button.dataset.internalTraining);
      lib.details(rows.filter(row => row.type === 'INTERNAL' && row.noticeId === selected.noticeId));
    });
  }
}

function calendarLesson(row, target) {
  if (row.type === 'INTERNAL') return html`<article class="internal-card">
    <button type="button" class="cal-day" data-internal-training="${row.id}">
      <span class="internal-time"><time>${hours(row)}</time>${kindTag(row)}</span>
      <strong>${row.title}</strong><small>${coach(row.coachName)}</small></button></article>`;
  return html`<article><a class="cal-day" href="${target}"><time>${hours(row)}</time><strong>${row.title}</strong>
    <small>${coach(row.coachName)} · ${kindTag(row)} · ${row.bookedCount + ' / ' + row.capacity + ' 人' + (showsClosed(row) ? ' · 已停开' : '')}</small>${row.type === 'GROUP' ? html`<small>${feeLabel(row)}</small>` : ''}</a></article>`;
}

function coachChoices(choices, selected) {
  return html`<fieldset class="coach-field"><legend>教练（可多选）</legend><div class="coach-options">
    ${choices.map(c => html`<label><input type="checkbox" name="coachIds" value="${c.id}" ${selected.includes(c.id) ? 'checked' : ''}>
      ${coach(c.name)}${c.enabled === false ? '（已停用）' : ''}</label>`)}
    ${!choices.length ? '暂无可选教练' : ''}</div></fieldset>`;
}

function coachSelection(form, initial) {
  let ordered = initial;
  const inputs = [...form.querySelectorAll('[name=coachIds]')];
  return () => {
    const checked = inputs.filter(input => input.checked).map(input => input.value);
    ordered = [...ordered.filter(id => checked.includes(id)), ...checked.filter(id => !ordered.includes(id))];
    const message = ordered.length ? '' : '请至少选择一位教练。';
    inputs[0]?.setCustomValidity(message);
    return ordered;
  };
}

function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date || '') && Number.isFinite(Date.parse(date + 'T00:00:00Z'));
}
export async function schedule(ctx) {
  const context = await ctx.api('/context');
  const date = validDate(ctx.query.get('date')) ? ctx.query.get('date') : context.today;
  const first = mondayOfWeek(date) || mondayOfWeek(context.today);
  const days = Array.from({ length: 7 }, (_, i) => addDays(first, i));
  const [all, { bindTrainingNotices }] = await Promise.all([
    ctx.api(weekSchedule(first)), import('./training-notice.js')
  ]);
  const selectedCoach = ctx.query.get('coach') || '';
  const classes = all.filter(row => !selectedCoach || assignedCoaches(row).includes(selectedCoach));
  const dailyLessons = classes.filter(row => row.date === date);
  const dayUrl = target => href('schedule', { date: target, coach: selectedCoach });
  const heads = days.map(day => html`<div class="${day === date ? 'current' : ''}"><a class="cal-day" href="${dayUrl(day)}"
    aria-label="${monthDay(day)} ${weekdays[weekday(day)]}"><span>${weekdays[weekday(day)]}</span><b>${Number(day.slice(8))}</b></a></div>`);
  const cells = days.map(day => {
    const lessons = classes.filter(row => row.date === day);
    return html`<div class="${day === date ? 'current' : ''}">${lessons.length ?
      lessons.map(row => calendarLesson(row, dayUrl(day))) :
      html`<a class="cal-day" href="${dayUrl(day)}" aria-label="查看${monthDay(day)}排课"><span class="dash">—</span></a>`}</div>`;
  });
  const duration = first.slice(0, 7) === days[6].slice(0, 7) ? Number(days[6].slice(8)) + '日' : monthDay(days[6]);
  const root = ctx.show(html`${title('排课', buttons(link('周期模板', 'classTemplates', { date }, 'wb outline'),
    html`<button type="button" class="wb outline" data-saved-notices>已存通知</button>`,
    html`<button type="button" class="wb outline" data-manual-notice>＋ 新增训练通知</button>`,
    link('＋ 新增课程', 'newClass', { date }, 'wb')))}
    <div class="tool-row"><b class="week-range">${monthDay(first)} — ${duration}</b>${buttons(
      link('上一周', 'schedule', { date: addDays(date, -7), coach: selectedCoach }, 'wb outline'),
      link('本周', 'schedule', { date: context.today, coach: selectedCoach }, 'wb outline'),
      link('下一周', 'schedule', { date: addDays(date, 7), coach: selectedCoach }, 'wb outline'))}
      ${filter('教练', 'coach', [['', '全部'], ...context.coaches.map(c => [c.id, coach(c.name)])], selectedCoach)}</div>
    <div class="cal"><div class="calhead">${heads}</div><div class="calbody">${cells}</div></div>
    ${box(monthDay(date) + ' · ' + weekdays[weekday(date)], classTable(dailyLessons, date))}`);
  if (!root) return;
  bindAgenda(ctx, root, classes, date, context.coaches);
  ctx.scheduleDrafts.lessons ??= new Map();
  bindTrainingNotices(ctx, root, dailyLessons.filter(row => row.type === 'GROUP'), date, ctx.scheduleDrafts.lessons);
  for (const button of root.querySelectorAll('[data-delete]')) button.onclick = () => ctx.perform(async () => {
    const row = classes.find(item => item.id === button.dataset.delete);
    const bookedCount = row.type === 'PRIVATE' ? 1 : row.bookedCount;
    if (!await confirmAction('删除课程', row.title + ' · ' + row.date + ' ' + hours(row) + '。将取消 ' + bookedCount + ' 笔预约，已占课时全部释放。')) return;
    await ctx.write('/schedule/' + row.type + '/' + encodeURIComponent(row.id), 'DELETE', { startsAt: row.startsAt, bookedCount });
    if (ctx.active()) { ctx.notice('课程已删除'); ctx.refresh(); }
  });
  root.querySelector('[name=coach]').onchange = event => ctx.navigate('schedule', { date, coach: event.target.value });
}

function minuteTime(minute) {
  if (!Number.isFinite(minute)) return '—';
  return String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
}
export async function classTemplates(ctx) {
  const rows = await ctx.api('/class-templates');
  const date = ctx.query.get('date');
  ctx.show(html`${title('周期模板', buttons(link('返回周课表', 'schedule', { date }),
    link('＋ 新增周期课程', 'newClass', { date, repeat: 'weekly' }, 'wb')))}
    ${box('周期课程', table(['课程', '每周开课', '教练', '状态', '操作'], rows.map(row => [
      html`${kindTag(row)} ${row.title}<small class="entry-note">${feeLabel(row)}</small>`, row.weekdays.map(day => weekdays[day]).join('、') + ' · ' + row.startMinutes.map(minuteTime).join('、'),
      coach(row.coachName), row.enabled ? '已启用' : '已暂停', link('编辑模板', 'classCoaches', { date, template: row.id })
    ]), '暂无周期模板'))}`);
}

function rowSettings(row) {
  return {
    title: row.title, trainingPlan: row.trainingPlan, venue: row.venue, date: row.date, duration: row.duration, capacity: row.capacity, classKind: row.classKind, chargeMinutes: row.points,
    courseTypeId: null, coachIds: assignedCoaches(row), coachId: row.coachId,
    startMinute: row.startMinute, startMinutes: row.startMinutes ?? [row.startMinute], weekdays: row.weekdays ?? [],
    ...(row.status ? { status: row.status } : { enabled: row.enabled })
  };
}

function extraTime(value) {
  return html`<div class="extra-time">${field('同日其他开课时间', 'extraTime', value, { type: 'time' })}
    <button type="button" class="txt" data-remove-time>移除</button></div>`;
}

function recurringFields(days, times) {
  return html`<div data-recurring><fieldset class="coach-field"><legend>每周开课日</legend>
    <div class="coach-options">${[1, 2, 3, 4, 5, 6, 0].map(day => html`<label><input type="checkbox" name="weekday" value="${day}"
      ${days.includes(day) ? 'checked' : ''}>${weekdays[day]}</label>`)}</div></fieldset>
    <div data-times>${times.slice(1).map(t => extraTime(minuteTime(t)))}</div>
    <button type="button" class="txt" data-add-time>＋ 添加同日时段</button>
    <small class="entry-note">每天最多 6 个时段，训练时长和课时费用相同。</small></div>`;
}

export async function newClass(ctx) {
  const context = await ctx.api('/context');
  const copy = ctx.query.get('copy');
  if (!copy) return classEditor(ctx, context, context.coaches);
  const first = mondayOfWeek(ctx.query.get('date'));
  if (!first) throw Error('请选择历史课程。');
  const rows = await ctx.api(weekSchedule(first));
  const source = rows.find(item => item.id === copy && item.type === 'GROUP' && Date.parse(item.startsAt) <= Date.now());
  if (!source) throw Error('未找到这节历史课程。');
  const choices = [...context.coaches];
  assignedCoaches(source).forEach((id, index) => {
    if (!choices.some(c => c.id === id)) choices.push({ id, name: source.coachName.split('、')[index], enabled: false });
  });
  return classEditor(ctx, context, choices, undefined, undefined, source);
}

export async function classCoaches(ctx) {
  const templateId = ctx.query.get('template');
  const id = templateId || ctx.query.get('id');
  const path = templateId ? '/class-templates' : '/classes?date=' + encodeURIComponent(ctx.query.get('date'));
  const [context, coaches, rows] = await Promise.all([ctx.api('/context'), ctx.api('/coaches'), ctx.api(path)]);
  const row = rows.find(item => item.id === id);
  if (!row) throw Error('未找到这项排课，请返回排课。');
  if (!templateId && Date.parse(row.startsAt) <= Date.now()) {
    ctx.navigate('schedule', { date: row.date });
    return;
  }
  return classEditor(ctx, context, coaches.filter(c => c.enabled || assignedCoaches(row).includes(c.id)), row, path);
}

function classEditor(ctx, context, choices, row, path, seed = row) {
  const selectedDate = ctx.query.get('date');
  const date = row?.date ?? (seed ? addDays(context.today, 1) : validDate(selectedDate) && selectedDate >= context.today && selectedDate <= context.lastDate ? selectedDate : context.today);
  const existing = row ? rowSettings(row) : null;
  const template = Boolean(row?.weekdays);
  const repeating = template || ctx.query.get('repeat') === 'weekly';
  const initial = seed ? assignedCoaches(seed) : choices.slice(0, 1).map(c => c.id);
  const back = template ? 'classTemplates' : 'schedule';
  const returnDate = selectedDate || context.today;
  const heading = template ? '编辑周期模板' : row ? '编辑课程班次' : seed ? '再来一课' : '新增课程';
  const action = row ? '保存修改' : '发布课程';
  const days = existing?.weekdays ?? [weekday(date)];
  const classFields = html`${select('课型','classKind',[['LARGE','大团队训练'],['SMALL','精品小团课']],seed?.classKind || 'LARGE')}
      ${field('课程名称', 'title', seed?.title, { maxLength: 50 })}
      <label class="w-field plan-field"><span>训练计划（选填）</span><textarea name="trainingPlan" rows="3" maxlength="500"
        placeholder="填写本节训练内容，登录后可见">${seed?.trainingPlan}</textarea></label>
      ${coachChoices(choices, initial)}
      ${field('训练场地', 'venue', seed?.venue, { maxLength: 50 })}
      ${field(template ? '起始日期' : '开课日期', 'date', date, { type: 'date', min: template ? undefined : context.today, max: context.lastDate })}
      ${field('开课时间', 'start', minuteTime(seed?.startMinute ?? 840), { type: 'time' })}
      ${field('结束时间', 'end', minuteTime(((seed?.startMinute ?? 840)+(seed?.duration ?? 60))%1440), { type: 'time' })}
      ${field('本课程课时费用（小时）', 'fee', (seed?.points ?? 60)/60, {type:'number', min:0.5})}
      ${!row ? select('重复', 'repeat', [['once', '仅本次'], ['weekly', '每周重复']], repeating ? 'weekly' : 'once') : ''}
      ${!row || template ? recurringFields(days, existing?.startMinutes ?? []) : ''}
      ${row ? select('状态', 'status', template ? [['on', '已启用'], ['off', '已停用']] : [['PUBLISHED', '已发布'], ['CLOSED', '已停开']],
        template ? (row.enabled ? 'on' : 'off') : row.status) : ''}`;
  const root = ctx.show(html`${title(heading, link(template ? '返回周期模板' : '返回周课表', back, { date: returnDate }))}
    <div class="split create">${box('课程与时段', html`<form class="form-pad form-grid" id="class-form">${classFields}${field('容量（人）', 'capacity', seed?.capacity, {type:'number', min:1, max:500})}</form>`)}
    ${box(row ? '保存前核对' : '发布前核对', html`<div id="summary"></div><div class="decision">
      ${template ? html`<p>模板变更应用到尚无预约且未单独调整的后续班次。</p>` : ''}
      ${buttons(link('取消', back, { date: returnDate }, 'wb outline'), submit(action, 'class-form'))}</div>`)}</div>`);
  if (!root) return;
  const form = root.querySelector('form');
  const readCoaches = coachSelection(form, initial);
  const preview = root.querySelector('#summary');
  const fields = form.elements;
  const group = form.querySelector('[data-recurring]');
  if (group) {
    const times = group.querySelector('[data-times]');
    group.querySelector('[data-add-time]').onclick = () => {
      if (times.childElementCount >= 5) return;
      times.insertAdjacentHTML('beforeend', extraTime('').value);
      update();
      times.lastElementChild.querySelector('input').focus();
    };
    times.onclick = event => {
      if (!event.target.matches('[data-remove-time]')) return;
      event.target.closest('.extra-time').remove();
      update();
    };
  }
  root.querySelector('[type=submit]').disabled = !choices.length;
  fields.fee.step = 'any';
  let feeEdited = seed && seed.points !== Math.max(30,seed.duration);
  function draft() {
    const capacity = Number(fields.capacity.value);
    const data = new FormData(form);
    const weekly = template || data.get('repeat') === 'weekly';
    const startMinute = fields.start.valueAsNumber / 60000;
    const startMinutes = [startMinute];
    const end = fields.end.valueAsNumber / 60000;
    const duration = (end === 0 ? 1440 : end) - startMinute;
    const coachIds = readCoaches();
    const enabled = !row || (template ? fields.status.value === 'on' : fields.status.value === 'PUBLISHED');
    const inactive = enabled && choices.some(c => c.enabled === false && coachIds.includes(c.id));
    if (inactive) form.querySelector('[name=coachIds]').setCustomValidity('请移除或更换已停用的教练。');
    if (group) {
      group.hidden = !weekly;
      const extra = group.querySelectorAll('[name=extraTime]');
      group.querySelector('[data-add-time]').hidden = extra.length >= 5;
      for (const input of extra) {
        input.disabled = !weekly;
        if (!weekly) continue;
        const time = input.valueAsNumber / 60000;
        input.setCustomValidity(startMinutes.includes(time) ? '同一天的开课时间不能重复' :
          time + duration > 1440 ? '每个时段须在当天结束' : '');
        if (Number.isFinite(time)) startMinutes.push(time);
      }
      group.querySelector('[name=weekday]').setCustomValidity(weekly && !data.has('weekday') ? '请选择每周开课日。' : '');
    }
    fields.end.setCustomValidity(duration <= 0 || duration > 720 ? '结束时间须晚于开始时间，课程最长 12 小时' : '');
    return { title: fields.title.value.trim(), trainingPlan: fields.trainingPlan.value.trim(), venue: fields.venue.value.trim(), date: fields.date.value, duration, capacity,
      classKind:fields.classKind.value, chargeMinutes: Math.round(Number(fields.fee.value)*60), courseTypeId: null, coachIds, coachId: coachIds[0],
      startMinute, startMinutes, weekdays: weekly ? data.getAll('weekday').map(Number).sort() : [],
      ...(row ? (template ? { enabled } : { status: fields.status.value }) : {}) };
  }
  let weekdaysChanged = false;
  function update(event) {
    if (event?.target.name === 'weekday') weekdaysChanged = true;
    if (!row && !weekdaysChanged && event?.target.name === 'date' && fields.date.value) {
      const day = weekday(fields.date.value);
      for (const box of form.querySelectorAll('[name=weekday]')) box.checked = Number(box.value) === day;
    }
    const value = draft();
    if (event?.target === fields.fee) feeEdited = Boolean(fields.fee.value);
    if (!feeEdited && value.duration > 0 && event?.target !== fields.fee) fields.fee.value = String(Math.max(30,value.duration)/60);
    const fee = Number(fields.fee.value) * 60;
    fields.fee.setCustomValidity(Math.abs(fee-Math.round(fee))>0.00001 ? '课时费用须能换算为整分钟' : '');
    if (row?.bookedCount) fields.capacity.min = row.bookedCount;
    preview.innerHTML = details([
      ['日期', value.date ? monthDay(value.date) + ' · ' + weekdays[weekday(value.date)] : '—'],
      ...(value.weekdays.length ? [['每周', value.weekdays.map(d => weekdays[d]).join('、')]] : []),
      ['时段', value.duration > 0 ? value.startMinutes.map(t => minuteTime(t) + '–' + minuteTime(t + value.duration)).join('、') : '—'],
      ['教练', value.coachIds.map(id => coach(choices.find(c => c.id === id).name)).join('、') || '—'],
      ...(row?.bookedCount ? [['已占名额', row.bookedCount + ' 人']] : []),
      ['课时费用',fields.fee.value+' 小时'],
      ['课型 / 容量',(value.classKind==='SMALL'?'精品小团课':'大团队训练')+' · '+value.capacity+' 人']
    ]).value;
  }
  form.oninput = form.onchange = update;
  update();
  form.onsubmit = event => {
    event.preventDefault();
    const value = draft();
    ctx.perform(async () => {
      if (!row) {
        const result = await ctx.write('/classes', 'POST', value, true);
        if (ctx.active()) { ctx.notice('已发布 ' + result.count + ' 节课程'); ctx.navigate('schedule', { date: value.date }); }
        return;
      }
      if (JSON.stringify(value) !== JSON.stringify(existing)) {
        if ((template && row.enabled && !value.enabled) || (!template && row.status === 'PUBLISHED' && value.status === 'CLOSED')) {
          if (!await confirmAction(template ? '停用模板' : '停开班次', template ? '将移除后续尚无预约且未单独调整的班次。' : row.title + ' · ' + hours(row)+'。将取消 '+row.bookedCount+' 笔预约并释放全部占用课时。')) return;
        }
        const latest = (await ctx.api(path, true)).find(item => item.id === row.id);
        if (!ctx.active()) return;
        if (!latest || JSON.stringify(rowSettings(latest)) !== JSON.stringify(existing)) {
          ctx.notice('排课已被修改，请核对最新内容。');
          ctx.refresh();
          return;
        }
        await ctx.write((template ? '/class-templates/' : '/class-sessions/') + encodeURIComponent(row.id), 'PUT',!template && value.status==='CLOSED'?{...value,expectedBookedCount:row.bookedCount}:value, template);
      }
      if (ctx.active()) { ctx.notice('排课已保存'); ctx.navigate(back, { date: template ? returnDate : value.date }); }
    });
  };
}
