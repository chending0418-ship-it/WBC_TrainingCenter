import { html, table, weekday, weekdays } from './ui.js';
import { freshNotice, openManualNotice } from './manual-notice.js';

export function manualLibrary(ctx, root, date, coaches) {
  const choices = coaches.slice();
  let unsaved;
  function edit(record) {
    openManualNotice(ctx, root, record, choices, () => {
      if (record === unsaved) unsaved = null;
    });
  }
  function create() {
    unsaved ??= { id: crypto.randomUUID(), revision: 0, draft: freshNotice(date) };
    edit(unsaved);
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
        row.title, row.venue, row.coaches.map(c => c.name).join('、'),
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
          const path = '/manual-notices/' + row.id;
          let record = await ctx.api(path);
          if (current() && record.revision < row.revision) record = await ctx.api(path, true);
          if (!current()) return;
          dialog.close();
          // The session cache must never receive unsaved edits.
          edit(structuredClone(record));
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
  return { create, browse };
}
