import { html, hours, mondayOfWeek, weekday, weekdays } from './ui.js';
import { drawTrainingNotice } from './notice-renderer.js';
import { saveNotice } from './notice-storage.js';

const emptyItem = () => ({ title: '', details: [] });
const defaultItem = row => ({ title: !row.trainingPlan?.trim() && row.title.length <= 18 ? row.title : '', details: [] });

function organize(ctx, draft) {
  const { id, title, trainingPlan, startsAt, endsAt, coachName, venue } = draft.row;
  draft.error = null;
  draft.pending = ctx.postQuote('/training-notice/' + encodeURIComponent(id), {
    title, trainingPlan, startsAt, endsAt, coachName, venue
  }).then(({ items, warning, revision, saved, cached }) => {
    Object.assign(draft, { warning, revision, saved, cached, original: JSON.stringify(items) });
    draft.items = items.length ? items : [defaultItem(draft.row)];
  }).catch(error => {
    draft.error = error;
  }).finally(() => { draft.pending = null; });
}

export function bindTrainingNotices(ctx, root, rows, date, coaches) {
  const manual = root.querySelector('[data-manual-notice]');
  const saved = root.querySelector('[data-saved-notices]');
  let library;
  async function openManual(savedOnly) {
    if (!ctx.active() || root.querySelector('dialog[open]')) return;
    manual.disabled = saved.disabled = true;
    try {
      const { manualLibrary } = await import('./manual-library.js');
      if (ctx.active() && !root.querySelector('dialog[open]')) {
        library ??= manualLibrary(ctx, root, date, coaches);
        if (savedOnly) library.browse();
        else library.create();
      }
    } catch { ctx.notice('通知编辑器加载失败，请刷新后重试。'); }
    finally { manual.disabled = saved.disabled = false; }
  }
  manual.onclick = () => openManual(false);
  saved.onclick = () => openManual(true);
  // Keep in-flight requests and manual changes with this schedule view only.
  const drafts = new Map();
  function draftFor(row) {
    if (!drafts.has(row.id)) {
      const draft = { row, revision: '', items: [defaultItem(row)] };
      drafts.set(row.id, draft);
      organize(ctx, draft);
    }
    return drafts.get(row.id);
  }
  for (const button of root.querySelectorAll('[data-training-notice]')) {
    button.onclick = () => {
      if (!ctx.active() || root.querySelector('dialog[open]')) return;
      const row = rows.find(item => item.id === button.dataset.trainingNotice);
      const matches = rows.filter(other => other.id !== row.id && other.date === row.date &&
        other.venue === row.venue && other.coachName === row.coachName &&
        JSON.stringify(other.coachIds) === JSON.stringify(row.coachIds) &&
        other.status === 'PUBLISHED' && (other.endsAt <= row.startsAt || other.startsAt >= row.endsAt));
      openNotice(ctx, root, draftFor(row), matches, draftFor);
    };
  }
}

export function bindItems(fields, items, redraw, update) {
  fields.querySelectorAll('.notice-item').forEach((field, index) => {
    const item = items[index];
    field.oninput = () => {
      item.title = field.querySelector('input').value;
      item.details = field.querySelector('textarea').value.split('\n');
      update(100);
    };
    field.querySelector('[data-remove]').onclick = () => {
      items.splice(index, 1);
      if (!items.length) items.push(emptyItem());
      redraw();
      update();
    };
  });
  fields.querySelector('[data-add]').onclick = () => {
    items.push(emptyItem());
    redraw();
    fields.querySelectorAll('input')[items.length - 1].focus();
    update();
  };
}

export function itemFields(item, index) {
  return html`<div class="notice-item">
    <span>${String(index + 1).padStart(2, '0')}</span>
    <input data-title aria-label="项目 ${index + 1} 名称" placeholder="训练项目" value="${item.title}">
    <button class="txt" data-remove aria-label="移除项目 ${index + 1}">移除</button>
    <textarea data-details rows="2" aria-label="项目 ${index + 1} 说明" placeholder="训练说明（选填，每行一句）">${item.details.join('\n')}</textarea>
  </div>`;
}

// A CSS-only reduction from the 2160 px original loses thin strokes on desktop.
export function thumbnail(canvas) {
  const thumb = document.createElement('canvas');
  thumb.width = 540;
  thumb.height = Math.round(canvas.height * thumb.width / canvas.width);
  const context = thumb.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  return thumb;
}

export function downloadImage(blob, date, lessons) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'WBC训练通知-' + date + '-' + lessons.map(row => hours(row).replaceAll(':', '')).join('_') + '.png';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function openNotice(ctx, root, main, matches, draftFor) {
  const { date, venue, coachName } = main.row;
  const dialog = document.createElement('dialog');
  dialog.className = 'training-notice';
  dialog.setAttribute('aria-label', '生成训练通知');
  dialog.innerHTML = html`
    <header><div><h2>生成训练通知</h2>
      <div class="secondary">${date} ${weekdays[weekday(date)]} · ${venue} · ${coachName.split('、').map((name, i, names) =>
        html`<span class="notice-coach">${name}${i < names.length - 1 ? '、' : ''}</span>`)}
      </div></div>
      <button class="txt" data-close autofocus>关闭</button></header>
    <div class="notice-body">
      <div class="notice-editor">
        ${matches.length ? html`<label class="notice-combine">合并同日课程
          <select class="w-select">
            <option value="">仅生成本节课</option>
            ${matches.map(item => html`<option value="${item.id}">${hours(item)} · ${item.title}</option>`)}
          </select></label>` : ''}
        <div data-lessons></div>
      </div>
      <div class="notice-preview">
        <div><b>图片预览</b><button class="txt" data-zoom>放大预览</button></div>
        <div class="notice-paper"></div>
        <div class="notice-warning" role="alert" data-check hidden></div>
      </div>
    </div>
    <footer><span class="secondary" role="status"></span>
      <button class="wb" data-refresh hidden>刷新排课</button>
      <button class="wb" data-download disabled>保存并下载</button></footer>
  `.value;
  const get = selector => dialog.querySelector(selector);
  const contents = get('[data-lessons]');
  const paper = get('.notice-paper');
  const check = get('[data-check]');
  const status = get('[role=status]');
  const reload = get('[data-refresh]');
  const download = get('[data-download]');
  const zoom = get('[data-zoom]');
  const close = get('[data-close]');
  const editor = get('.notice-editor');
  const current = () => ctx.active() && dialog.open && dialog.isConnected;
  let selected = [main];
  let generation = 0;
  let timer;
  let poster;
  let ready;
  let saving = false;

  function previewStatus(lessons) {
    if (lessons.every(lesson => lesson.saved)) return '已载入保存的通知。修改不会影响排课。';
    if (selected.every((draft, i) => draft.original === JSON.stringify(lessons[i].items))) {
      return selected.every(draft => draft.cached) ? '已载入整理稿。保存通知不会影响排课。' :
        '整理稿已自动保存。保存通知不会影响排课。';
    }
    return '请核对训练内容。保存只更新通知，不会修改排课。';
  }

  function displayPoster() {
    zoom.disabled = !poster;
    if (!poster) return paper.replaceChildren();
    const display = dialog.classList.contains('expanded') ? poster : thumbnail(poster);
    display.setAttribute('aria-label', 'WBC 训练通知图片');
    paper.replaceChildren(display);
  }

  function preview(delay = 0) {
    const version = ++generation;
    clearTimeout(timer);
    ready = null;
    reload.hidden = true;
    download.hidden = false;
    download.disabled = true;
    status.classList.remove('error');
    status.textContent = '正在更新预览…';
    const message = selected.filter(draft => draft.warning)
      .map(({ row, warning }) => hours(row) + ' · ' + warning).join('\n');
    if (message !== check.textContent) check.textContent = message;
    check.hidden = !message;
    timer = setTimeout(async () => {
      if (!current()) return;
      try {
        const lessons = selected.map(({ row, items, pending, error, revision, saved, original }) => {
          if (error?.code === 'NOTICE_STALE') throw error;
          const { id, title, date, startsAt, endsAt, venue, coachName } = row;
          const cleaned = pending ? [] : items.map(item => ({
            title: item.title.trim(), details: item.details.map(t => t.trim()).filter(Boolean)
          }));
          return { id, title, date, startsAt, endsAt, venue, coachName, revision, items: cleaned,
            saved: Boolean(saved && JSON.stringify(cleaned) === original) };
        });
        const pending = selected.some(draft => draft.pending);
        const incomplete = lessons.some(lesson => lesson.items.some(item => !item.title));
        // A slower first render must never replace a more recent edit or selection.
        const canvas = document.createElement('canvas');
        for (const lesson of lessons) lesson.items = lesson.items.filter(item => item.title);
        await drawTrainingNotice(canvas, lessons, ctx);
        if (!current() || version !== generation) return;
        poster = canvas;
        displayPoster();
        download.disabled = pending || incomplete;
        if (!download.disabled) ready = { canvas, lessons };
        status.textContent = pending ? '正在读取并整理训练计划…' : incomplete ? '请填写训练项目名称。' : previewStatus(lessons);
      } catch (error) {
        if (!current() || version !== generation) return;
        poster = null;
        displayPoster();
        if (error.code === 'NOTICE_STALE') {
          reload.hidden = false;
          download.hidden = true;
          check.hidden = true;
          dialog.classList.remove('expanded');
          zoom.textContent = '放大预览';
        }
        status.classList.add('error');
        status.textContent = error.message;
      }
    }, delay);
  }

  function section(draft) {
    const { row } = draft;
    const block = document.createElement('section');
    block.innerHTML = html`<div class="notice-lesson"><strong>${hours(row)}</strong> ${row.title}
      ${row.status === 'CLOSED' ? '（已停开）' : ''}</div>
      ${row.trainingPlan?.trim() ? html`<details><summary>查看原训练计划</summary><div>${row.trainingPlan}</div></details>` : ''}
      <div data-fields></div>`.value;
    const fields = block.querySelector('[data-fields]');
    function refresh() {
      const { error, pending, items } = draft;
      if (pending) {
        fields.innerHTML = html`<div class="notice-pending" role="status">${row.trainingPlan?.trim() ? '正在整理训练计划…' : '正在读取通知…'}</div>`.value;
        pending.then(() => {
          if (!current() || !block.isConnected) return;
          refresh();
          preview();
        });
        return;
      }
      if (error?.code === 'NOTICE_STALE') {
        // Keep edits available to copy before reloading a conflicting version.
        fields.innerHTML = items.some(item => item.title) ? html`${items.map(itemFields)}`.value : '';
        fields.querySelectorAll('input, textarea').forEach(input => { input.readOnly = true; });
        fields.querySelectorAll('button').forEach(button => button.remove());
        return;
      }
      fields.innerHTML = html`
        ${!row.trainingPlan?.trim() && !draft.saved ? html`<div class="secondary">本节课未填写训练计划，${row.title.length <= 18 ?
          '已用课程名称作为项目，可直接编辑。' : '请填写训练项目，名称最多 18 字。'}</div>` : ''}
        ${error ? html`<div class="notice-warning" role="alert">${error.message}
          <button class="txt" data-retry>重试</button></div>` : ''}
        ${items.map(itemFields)}
        <button class="txt" data-add ${items.length >= 8 ? 'disabled' : ''}>＋ 添加项目</button>`.value;
      bindItems(fields, items, refresh, preview);
      if (error) fields.querySelector('[data-retry]').onclick = () => {
        if (items.some(item => item.title || item.details.some(Boolean)) &&
            !window.confirm('重新整理会替换本节课手动填写的内容，是否继续？')) return;
        organize(ctx, draft);
        refresh();
        preview();
      };
    }
    refresh();
    return block;
  }

  function showLessons() {
    selected.sort((a, b) => a.row.startsAt.localeCompare(b.row.startsAt));
    contents.replaceChildren(...selected.map(section));
    preview();
  }
  if (matches.length) get('select').onchange = event => {
    const extra = matches.find(row => row.id === event.target.value);
    selected = extra ? [main, draftFor(extra)] : [main];
    showLessons();
  };
  reload.onclick = () => {
    dialog.close();
    ctx.perform(async () => {
      await ctx.api('/schedule?view=week&date=' + mondayOfWeek(date), true);
      ctx.refresh();
    });
  };
  zoom.onclick = () => {
    const large = dialog.classList.toggle('expanded');
    zoom.textContent = large ? '返回编辑' : '放大预览';
    displayPoster();
    paper.scrollTop = 0;
  };
  download.onclick = async event => {
    if (event.detail > 1 || saving || !ready || !current()) return;
    const { canvas, lessons } = ready;
    const payload = selected.map(({ row, revision }, i) => ({ row, revision, items: lessons[i].items }));
    saving = true;
    editor.inert = true;
    close.disabled = true;
    download.disabled = true;
    status.classList.remove('error');
    status.textContent = '正在保存通知…';
    try {
      const { blob, revisions } = await saveNotice(ctx, payload, canvas);
      if (!current()) return;
      selected.forEach((draft, i) => {
        draft.revision = revisions[i];
        draft.original = JSON.stringify(payload[i].items);
        draft.saved = true;
        draft.error = null;
      });
      contents.replaceChildren(...selected.map(section));
      downloadImage(blob, date, lessons);
      status.textContent = '通知已保存，已开始下载图片。';
    } catch (error) {
      if (!current()) return;
      if (error.code === 'NOTICE_STALE') {
        selected.forEach(draft => { draft.error = error; });
        showLessons();
        return;
      }
      status.classList.add('error');
      status.textContent = error.message;
    } finally {
      saving = false;
      editor.inert = false;
      close.disabled = false;
      download.disabled = !ready;
    }
  };
  close.onclick = () => dialog.close();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => {
    clearTimeout(timer);
    dialog.remove();
  };
  root.append(dialog);
  dialog.showModal();
  showLessons();
}
