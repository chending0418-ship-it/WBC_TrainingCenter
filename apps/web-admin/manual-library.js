import { coach, confirmAction, hours, html, table, weekday, weekdays } from './ui.js';
import { freshNotice, openManualNotice } from './manual-notice.js';

export function manualLibrary(ctx, root, date, coaches) {
  const choices = coaches.slice();
  const state = ctx.scheduleDrafts;
  function edit(record) {
    openManualNotice(ctx, root, record, choices, () => {
      if (record === state.unsaved) state.unsaved = null;
    });
  }
  function create() {
    state.unsaved ??= { id: crypto.randomUUID(), revision: 0, scheduled: true, draft: freshNotice(date) };
    edit(state.unsaved);
  }
  async function openSaved(dialog, id, revision) {
    const current = () => ctx.active() && dialog.open && dialog.isConnected;
    const path = '/manual-notices/' + encodeURIComponent(id);
    let record = await ctx.api(path);
    if (current() && record.revision < revision) record = await ctx.api(path, true);
    if (!current()) return;
    dialog.close();
    // The session cache must never receive unsaved edits.
    edit(structuredClone(record));
  }

  function details(periods) {
    const { noticeId, revision, title, date, venue, coachName, periodCount } = periods[0];
    const dialog = document.createElement('dialog');
    dialog.className = 'internal-training';
    dialog.setAttribute('aria-label', '内部训练详情');
    dialog.innerHTML = html`
      <header><span class="kind-tag internal-tag">内部训练</span><button type="button" class="txt" data-close>关闭</button></header>
      <h2>${title}</h2>
      <div class="secondary">${date} ${weekdays[weekday(date)]} · ${venue}</div>
      <div class="secondary">${coach(coachName)}</div>
      ${periods.map(period => html`<section><b>${hours(period)}</b>
        <div class="plan-text">${period.trainingPlan || '暂无训练计划'}</div></section>`)}
      <div class="error" role="alert"></div>
      <footer><button type="button" class="txt" data-cancel-internal>取消日程</button>
        <button type="button" class="wb" data-edit-notice="${noticeId}">打开编辑</button></footer>`.value;
    const current = () => ctx.active() && dialog.open && dialog.isConnected;
    const error = dialog.querySelector('[role=alert]');
    const cancel = dialog.querySelector('[data-cancel-internal]');
    let busy = false;
    async function perform(action) {
      if (busy || !current()) return;
      busy = dialog.inert = true;
      error.textContent = '';
      try {
        await action();
      } catch (e) {
        if (!current()) return;
        if (e.code === 'MANUAL_NOTICE_CHANGED' || e.code === 'MANUAL_NOTICE_NOT_FOUND') {
          dialog.close();
          ctx.notice(e.message);
          ctx.refreshAgenda();
        } else error.textContent = e.message;
      } finally {
        busy = dialog.inert = false;
      }
    }
    dialog.querySelector('[data-edit-notice]').onclick = () => perform(() => openSaved(dialog, noticeId, revision));
    cancel.onclick = () => perform(async () => {
      const message = date + '「' + title + '」的全部 ' + periodCount + ' 个时段将从工作日程移除。训练通知仍保留在「已存通知」中。';
      if (!await confirmAction('确认取消日程', message) || !current()) return;
      await ctx.write('/internal-trainings/' + encodeURIComponent(noticeId) + '/cancel', 'POST', { revision });
      if (!current()) return;
      dialog.close();
      ctx.notice('已取消全部时段，训练通知已保留。');
      ctx.refreshAgenda();
    });
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.oncancel = event => { if (busy) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    root.append(dialog);
    dialog.showModal();
  }

  function browse() {
    const dialog = document.createElement('dialog');
    dialog.className = 'saved-notices';
    dialog.setAttribute('aria-label', '已存通知');
    dialog.innerHTML = html`
      <header><div><h2>已存通知</h2>
        <div class="secondary">手动生成的训练通知，按最近修改时间排序。</div></div>
        <button type="button" class="txt" data-close>关闭</button></header>
      <div data-list></div>
      <footer><span class="secondary" role="status"></span>
        <button class="txt" data-more hidden>加载更多</button></footer>`.value;
    const current = () => ctx.active() && dialog.open && dialog.isConnected;
    const list = dialog.querySelector('[data-list]');
    const more = dialog.querySelector('[data-more]');
    const status = dialog.querySelector('[role=status]');
    const rows = new Map();
    let cursor = '', loading = false;
    function draw() {
      list.innerHTML = table(['训练日期', '通知标题', '训练场地', '教练员', '操作'], [...rows.values()].map(row => [
        html`${row.date} ${weekdays[weekday(row.date)]}<small class="entry-note">${row.periods.map(p => p.start + '–' + p.end).join('　')}</small>`,
        html`${row.title}<small class="entry-note">${row.scheduled ? '已加入工作日程' : '仅保存通知'}</small>`,
        row.venue, row.coaches.map(c => c.name).join('、'),
        html`<button class="txt" data-edit-notice="${row.id}">打开编辑</button>`
      ]), '暂无已存通知。请在排课页点「新增训练通知」，填写后保存。').value;
    }
    async function load(row) {
      if (loading || !current()) return;
      loading = true;
      more.disabled = list.inert = true;
      status.textContent = '正在打开…';
      try {
        if (row) {
          await openSaved(dialog, row.id, row.revision);
        } else {
          const page = await ctx.api('/manual-notices' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''));
          if (!current()) return;
          for (const item of page.items) rows.set(item.id, item);
          cursor = page.nextCursor;
          draw();
          status.textContent = '';
          more.textContent = '加载更多';
          more.hidden = !cursor;
        }
      } catch (e) {
        if (!current()) return;
        status.textContent = e.message;
        if (!row) {
          more.textContent = '重试';
          more.hidden = false;
        }
      } finally {
        more.disabled = list.inert = loading = false;
      }
    }
    more.onclick = () => load();
    list.onclick = event => {
      const editButton = event.target.closest('[data-edit-notice]');
      if (editButton) load(rows.get(editButton.dataset.editNotice));
    };
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    root.append(dialog);
    dialog.showModal();
    load();
  }
  return { create, browse, details };
}
