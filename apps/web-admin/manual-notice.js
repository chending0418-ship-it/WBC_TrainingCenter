import { field, html, mondayOfWeek } from './ui.js';
import { drawTrainingNotice } from './notice-renderer.js';
import { png } from './notice-storage.js';
import { bindItems, itemFields, thumbnail, downloadImage } from './training-notice.js';
import { bindNoticeCoaches } from './notice-coaches.js';

const emptyItem = () => ({ title: '', details: [] });
const newPeriod = () => ({ start: '', end: '', items: [emptyItem()] });
const hasContent = period => period.items.some(item => item.title.trim() || item.details.some(line => line.trim()));

export function freshNotice(date) {
  return { title: '', date, venue: '', coaches: [], trainingPlan: '', periods: [newPeriod()],
    source: '', warning: '', edited: false, single: false };
}

// Pasted chat messages sometimes contain Markdown line escapes and HTML spaces.
export function cleanPlan(value) {
  return value.replace(/\r\n?/g, '\n').replace(/\\[ \t]*(?=\n|$)/gm, '')
    .replace(/^(\s*\d+)\\\./gm, '$1.').replace(/&(?:#x20|#32|nbsp);/gi, ' ')
    .split('\n').map(line => line.trim()).join('\n').trim();
}

export function twoPeriods(text) {
  const split = text.search(/^(?:【|\[)?(?:下午|晚上|晚间)(?:训练)?(?:$|[：:【】\]\s\d])/m);
  return split > 0 && /^(?:【|\[)?(?:上午|早上)|^\d+[.、]|分钟|小时|\d\s*mins?\b/im.test(text.slice(0, split));
}

function minutes(time) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function checkTimes(periods) {
  for (const [index, { start, end }] of periods.entries()) {
    const label = periods.length > 1 ? '第' + (index + 1) + '段' : '训练';
    if (!start || !end) return '请填写' + label + '的开始和结束时间。';
    if (start >= end) return label + '的结束时间应晚于开始时间。';
    if (index && start < periods[index - 1].end) return '请按先后顺序填写两个时段，时间不能重叠。';
  }
  return '';
}

export function noticeData(draft) {
  const title = draft.title.trim();
  const date = draft.date >= '1900-01-01' && mondayOfWeek(draft.date) ? draft.date : '';
  const venue = draft.venue.trim();
  const coachName = draft.coaches.map(c => c.name).join('、');
  const instant = time => time && date ? date + 'T' + time + ':00+08:00' : '';
  const lessons = draft.periods.map(({ start, end, items }) => ({
    title: title || '训练通知', date, venue: venue || '待填写', coachName: coachName || '待填写',
    startsAt: instant(start), endsAt: instant(end),
    items: items.map(item => ({ title: item.title.trim(), details: item.details.map(s => s.trim()).filter(Boolean) }))
  }));
  const error = !title ? '请填写通知标题。' : !date ? '请选择训练日期。' : !venue ? '请填写训练场地。' :
    !coachName ? '请选择教练员。' : checkTimes(draft.periods) ||
    (lessons.some(lesson => lesson.items.some(item => !item.title)) ? '请填写训练项目名称，或粘贴原稿进行智能整理。' : '');
  for (const lesson of lessons) lesson.items = lesson.items.filter(item => item.title);
  return { lessons, error };
}

export function noticeSnapshot(draft) {
  const { lessons } = noticeData(draft);
  return {
    title: draft.title.trim(), date: draft.date, venue: draft.venue.trim(),
    coaches: draft.coaches.map(({ id, name }) => ({ id, name })),
    trainingPlan: cleanPlan(draft.trainingPlan),
    periods: draft.periods.map(({ start, end }, i) => ({ start, end, items: lessons[i].items })),
    source: draft.source, warning: draft.warning, edited: draft.edited, single: draft.single
  };
}

export function openManualNotice(ctx, root, record, choices, onSaved) {
  const { draft } = record;
  const initialDate = draft.date;
  const heading = () => record.revision ? '编辑训练通知' : '新增训练通知';
  let baseline = record.revision ? JSON.stringify(noticeSnapshot(draft)) : '';
  const dialog = document.createElement('dialog');
  dialog.className = 'training-notice manual-notice';
  dialog.setAttribute('aria-label', heading());
  dialog.innerHTML = html`
    <header><div><h2>${heading()}</h2>
      <div class="secondary">独立生成图片，不会新增或修改排课。</div></div>
      <button class="txt" data-close>关闭</button></header>
    <div class="notice-body">
      <div class="notice-editor">
        <div class="manual-info">
          ${field('通知标题', 'title', draft.title, { maxLength: 50, placeholder: '如 U10 训练计划' })}
          ${field('训练日期', 'date', draft.date, { type: 'date', min: '1900-01-01', max: '9999-12-31' })}
          ${field('训练场地', 'venue', draft.venue, { maxLength: 50, placeholder: '输入训练场地' })}
          <div data-notice-coaches></div>
        </div>
        <div data-times></div>
        <div class="manual-plan">
          <label class="w-field"><span>教练原稿（选填）</span>
            <textarea name="trainingPlan" rows="4" maxlength="5000" placeholder="粘贴教练发来的整段计划，上午和下午可一起粘贴。也可以直接在下方填写项目。">${draft.trainingPlan}</textarea>
          </label>
          <div class="plan-actions"><span class="secondary" data-plan-status></span>
            <button class="wb outline" data-organize>智能整理</button></div>
        </div>
        <div data-lessons></div>
      </div>
      <div class="notice-preview">
        <div><b>图片预览</b><button class="txt" data-zoom disabled>放大预览</button></div>
        <div class="notice-paper"></div>
        <div class="notice-warning" role="alert" data-check hidden></div>
      </div>
    </div>
    <footer><button class="txt" data-reset ${record.revision ? 'hidden' : ''}>清空重填</button>
      <button class="txt" data-copy hidden>另存为新通知</button>
      <span class="secondary" role="status"></span>
      <button class="wb outline" data-save-manual disabled>保存通知</button>
      <button class="wb" data-download disabled>保存并下载</button></footer>
  `.value;
  const get = selector => dialog.querySelector(selector);
  const editor = get('.notice-editor');
  const status = get('[role=status]');
  const planStatus = get('[data-plan-status]');
  const check = get('[data-check]');
  const download = get('[data-download]');
  const save = get('[data-save-manual]');
  const close = get('[data-close]');
  const reset = get('[data-reset]');
  const copy = get('[data-copy]');
  const organize = get('[data-organize]');
  const zoom = get('[data-zoom]');
  const paper = get('.notice-paper');
  const inputs = () => ({
    trainingPlan: cleanPlan(draft.trainingPlan), periods: draft.periods.map(({ start, end }) => ({ start, end }))
  });
  const current = () => ctx.active() && dialog.open && dialog.isConnected;
  let generation = 0, timer, canvas, ready, request, busy = false;
  const changedSinceSave = () => !baseline || baseline !== JSON.stringify(noticeSnapshot(draft));
  function controls() {
    const changed = changedSinceSave();
    save.disabled = busy || !ready || !changed;
    save.textContent = !record.revision ? '保存通知' : changed ? '保存修改' : '已保存';
    download.disabled = busy || !ready;
    download.textContent = changed ? '保存并下载' : '下载图片';
  }
  function lock(value) {
    busy = editor.inert = close.disabled = reset.disabled = copy.disabled = value;
    controls();
  }

  function display() {
    zoom.disabled = !canvas && !dialog.classList.contains('expanded');
    if (!canvas) return paper.replaceChildren();
    const image = dialog.classList.contains('expanded') ? canvas : thumbnail(canvas);
    image.setAttribute('aria-label', 'WBC 训练通知图片');
    paper.replaceChildren(image);
  }
  function preview(delay = 100) {
    const version = ++generation;
    clearTimeout(timer);
    ready = null;
    controls();
    const plan = inputs();
    const changed = draft.source && draft.source !== JSON.stringify(plan);
    const dateMatch = plan.trainingPlan.match(/(?:^|\D)(\d{1,2})月(\d{1,2})[日号]/);
    const mismatch = dateMatch && draft.date && (Number(dateMatch[1]) !== Number(draft.date.slice(5, 7)) ||
      Number(dateMatch[2]) !== Number(draft.date.slice(8)));
    const messages = [
      mismatch && `原稿日期是 ${dateMatch[1]} 月 ${dateMatch[2]} 日，请核对所选的训练日期。`,
      !changed && draft.warning,
      changed && '原稿或时段有调整，图片仍使用下方项目。请核对或重新整理。'
    ];
    check.textContent = messages.filter(Boolean).join('\n');
    check.hidden = !check.textContent;
    const upToDate = draft.source && !changed && !draft.edited;
    organize.disabled = !!request || !!upToDate || !plan.trainingPlan || !!checkTimes(plan.periods);
    organize.textContent = request ? '整理中…' : upToDate ? '已整理' :
      changed ? '重新整理' : draft.source ? '恢复整理稿' : '智能整理';
    planStatus.textContent = request ? '正在按时段整理训练项目…' : !plan.trainingPlan ? '' :
      checkTimes(plan.periods) || (changed ? '调整后可重新整理。' : draft.source ? '已整理，可继续编辑下方项目。' : '整理后可继续手动修改。');
    status.classList.remove('error');
    const { lessons, error } = noticeData(draft);
    status.textContent = error || '正在更新预览…';
    timer = setTimeout(async () => {
      if (!current()) return;
      try {
        const next = document.createElement('canvas');
        await drawTrainingNotice(next, lessons);
        if (!current() || version !== generation) return;
        canvas = next;
        display();
        if (!error && !request) {
          ready = lessons;
          controls();
          status.textContent = !changedSinceSave() ? '已保存，可在「已存通知」中打开。' :
            record.revision ? '修改尚未保存。' : '保存后可在排课页的「已存通知」中打开。';
        } else if (request) status.textContent = '正在整理训练项目…';
      } catch (e) {
        if (!current() || version !== generation) return;
        canvas = null;
        display();
        status.classList.add('error');
        status.textContent = e.message;
      }
    }, delay);
  }

  function showItems() {
    const contents = get('[data-lessons]');
    contents.innerHTML = html`${draft.periods.map(() => html`<section><strong class="notice-lesson"></strong><div data-fields></div></section>`)}`.value;
    contents.querySelectorAll('[data-fields]').forEach((fields, i) => {
      const { items } = draft.periods[i];
      const redraw = () => {
        fields.innerHTML = html`${items.map(itemFields)}
          <button class="txt" data-add ${items.length >= 8 ? 'disabled' : ''}>＋ 添加项目</button>`.value;
        bindItems(fields, items, redraw, delay => {
          draft.edited = true;
          request = null;
          preview(delay);
        });
      };
      redraw();
    });
    updateLabels();
  }
  function updateLabels() {
    dialog.querySelectorAll('.manual-duration').forEach((node, i) => {
      const { start, end } = draft.periods[i];
      node.textContent = start && start < end ? (minutes(end) - minutes(start)) + ' 分钟' : '';
    });
    dialog.querySelectorAll('.notice-lesson').forEach((node, i) => {
      const { start, end } = draft.periods[i];
      const label = start && end ? start + ' – ' + end + '　' : draft.periods.length > 1 ? '时段 ' + (i + 1) + '　' : '';
      node.textContent = label + '训练项目';
    });
  }
  function showTimes() {
    const times = get('[data-times]');
    times.innerHTML = html`${draft.periods.map(({ start, end }, i) => html`
      <div class="manual-period">
        <span>时段${draft.periods.length > 1 ? ' ' + (i + 1) : ''}</span>
        <input type="time" name="start" value="${start}" aria-label="时段 ${i + 1} 开始时间" required>
        <span>至</span>
        <input type="time" name="end" value="${end}" aria-label="时段 ${i + 1} 结束时间" required>
        <span class="manual-duration"></span>
        ${i ? html`<button class="txt" data-remove-period>移除时段</button>` :
    draft.periods.length === 1 ? html`<button class="txt" data-add-period>＋ 添加时段</button>` : ''}
      </div>`)}`.value;
    times.querySelectorAll('.manual-period').forEach((row, i) => {
      row.oninput = event => {
        draft.periods[i][event.target.name] = event.target.value;
        request = null;
        updateLabels();
        preview();
      };
    });
    const add = get('[data-add-period]');
    if (add) add.onclick = () => changePeriods(true);
    else get('[data-remove-period]').onclick = () => {
      if (hasContent(draft.periods[1]) && !window.confirm('移除第二个时段和其中的训练项目？')) return;
      changePeriods(false);
    };
  }
  function changePeriods(add) {
    request = null;
    if (add) draft.periods.push(newPeriod());
    else draft.periods.pop();
    draft.single = !add;
    showTimes();
    showItems();
    preview();
  }

  for (const input of editor.querySelectorAll('[name]')) {
    input.oninput = () => {
      draft[input.name] = input.value;
      if (input.name === 'trainingPlan') {
        request = null;
        const text = cleanPlan(input.value);
        if (!text) draft.single = false;
        if (!draft.single && draft.periods.length === 1 && twoPeriods(text)) changePeriods(true);
      }
      preview();
    };
  }
  get('[name=trainingPlan]').onchange = event => {
    draft.trainingPlan = event.target.value = cleanPlan(event.target.value);
  };
  organize.onclick = async () => {
    if (request || organize.disabled || !current()) return;
    const payload = inputs();
    if (draft.edited && draft.periods.some(hasContent) && !window.confirm('智能整理会替换下方已填写的项目，是否继续？')) return;
    const pending = ctx.postQuote('/training-notices/organize', payload);
    request = pending;
    preview();
    try {
      const result = await pending;
      // Editing a time, source or project while waiting takes precedence.
      if (!current() || request !== pending) return;
      result.sections.forEach(({ items }, i) => { draft.periods[i].items = items.length ? items : [emptyItem()]; });
      draft.edited = false;
      draft.source = JSON.stringify(payload);
      draft.warning = result.warning;
      request = null;
      showItems();
      preview(0);
      get('[data-lessons]').scrollIntoView({ block: 'nearest' });
    } catch (error) {
      if (!current() || request !== pending) return;
      request = null;
      preview();
      planStatus.textContent = error.message;
    }
  };

  zoom.onclick = () => {
    const large = dialog.classList.toggle('expanded');
    zoom.textContent = large ? '返回编辑' : '放大预览';
    display();
    paper.scrollTop = 0;
  };
  let copyId;
  async function persist(event, withImage, asCopy = false) {
    if (!ready || !current() || busy || event.detail > 1) return;
    lock(true);
    status.classList.remove('error');
    try {
      if (changedSinceSave() || asCopy) {
        const id = asCopy ? (copyId ??= crypto.randomUUID()) : record.id;
        const snapshot = noticeSnapshot(draft);
        status.textContent = '正在保存通知…';
        const saved = await ctx.write('/manual-notices/' + id, 'PUT', {
          revision: asCopy ? 0 : record.revision, draft: snapshot
        });
        record.id = saved.id;
        record.revision = saved.revision;
        baseline = JSON.stringify(snapshot);
        copyId = undefined;
        onSaved();
        if (!current()) return;
        copy.hidden = reset.hidden = true;
        get('h2').textContent = heading();
        dialog.setAttribute('aria-label', heading());
        status.textContent = '已保存，可在「已存通知」中打开。';
      }
      if (withImage) {
        const blob = await png(canvas);
        if (!current()) return;
        downloadImage(blob, ready[0].date, ready);
        status.textContent = '通知已保存，已开始下载图片。';
      }
    } catch (error) {
      if (!current()) return;
      if (error.code === 'MANUAL_NOTICE_CHANGED') copy.hidden = false;
      status.classList.add('error');
      status.textContent = error.message;
    } finally {
      lock(false);
    }
  }
  download.onclick = event => persist(event, true);
  save.onclick = event => persist(event, false);
  copy.onclick = event => persist(event, false, true);
  reset.onclick = () => {
    if (record.revision || !window.confirm('清空这份通知的内容并重新填写？')) return;
    Object.assign(draft, freshNotice(initialDate));
    dialog.close();
    openManualNotice(ctx, root, record, choices, onSaved);
  };
  function canClose() {
    return !busy && (!record.revision || !changedSinceSave() || window.confirm('修改尚未保存，确定放弃修改并关闭？'));
  }
  close.onclick = () => { if (canClose()) dialog.close(); };
  dialog.oncancel = event => { if (!canClose()) event.preventDefault(); };
  dialog.onclose = () => { clearTimeout(timer); dialog.remove(); };
  bindNoticeCoaches(ctx, get('[data-notice-coaches]'), choices, draft.coaches, () => preview(0), lock, current);
  showTimes();
  showItems();
  root.append(dialog);
  dialog.showModal();
  get('[name=title]').focus();
  preview(0);
}
