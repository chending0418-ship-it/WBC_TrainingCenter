import { html, href, link, title, box, empty, monthDay, datetime, addDays, mondayOfWeek, weekSchedule } from './ui.js';
import { exportsPage, roles } from './club.js';
import { playerLinks } from './player-links.js';
import { people, person, finance } from './people.js';
import { conversion } from './conversion.js';
import { schedule, newClass, classTable, classTemplates, classCoaches, bindAgenda, weeklyAgenda } from './schedule.js';
import { coaches, editCoach } from './coaches.js';
import { newBooking, bookingDay } from './admin-booking.js';
import { registrations, bookings } from './reviews.js';

import { announcements } from './announcements.js';

const menu = [
  ['dashboard', '工作台', 'dashboard'],
  ['announcements', '公告', 'announcements'], ['bookings', '预约', 'bookings'], ['schedule', '排课', 'schedule'],
  ['people', '队员', 'roster'], ['coaches', '教练', 'coaches'], ['roles', '家长', 'parents'],
  ['exportsPage', '数据导出', 'export']
];
const pages = { conversion, announcements, playerLinks, exportsPage, roles, dashboard, people, person, finance, schedule, newClass, classTemplates, classCoaches,
  coaches, editCoach, registrations, bookings, newBooking, bookingDay };
const workspace = document.querySelector('#workspace');
const identity = document.querySelector('.admin-label');
const sessionKey = 'wbc.web.admin.session';
const retryPrefix = 'wbc.web.admin.retry.';
let token = sessionStorage.getItem(sessionKey);
let generation = 0;
// Reads and in-flight requests are shared within the signed-in browser session.
const reads = new Map();
const freshForMs = 15_000;
let pendingWrite;
let noticeTimer;

function notice(message) {
  const element = document.querySelector('#notice');
  element.textContent = message;
  element.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { element.hidden = true; }, 4500);
}

function clearSession() {
  token = null;
  reads.clear();
  pendingWrite = undefined;
  document.querySelector('dialog[open]')?.close();
  sessionStorage.removeItem(sessionKey);
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(retryPrefix)) sessionStorage.removeItem(key);
  }
}

async function api(path, method = 'GET', payload, file = false) {
  const authorization = token;
  const headers = {};
  if (authorization) headers.Authorization = 'Bearer ' + authorization;
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch('/wbctraining/admin/api' + path, {
      method, headers, body: payload === undefined ? undefined : JSON.stringify(payload), cache: 'no-store'
    });
  } catch { throw new Error('无法连接服务器，请重试。'); }
  if (!response.ok) {
    if (response.status === 401 && authorization && authorization === token) {
      clearSession();
      render();
    }
    const failure = await response.json().catch(() => ({}));
    const error = new Error(failure.message || '请求未完成，请重试。');
    error.code = failure.code;
    throw error;
  }
  if (file) return response.blob();
  return response.status === 204 ? undefined : response.json();
}

function read(path) {
  const now = Date.now();
  for (const [key, entry] of reads) {
    if (entry.until <= now) reads.delete(key);
  }
  const saved = reads.get(path);
  if (saved) return saved.promise;
  const entry = { until: Infinity };
  entry.promise = api(path).then(result => {
    entry.until = Date.now() + freshForMs;
    if (path.startsWith('/schedule?')) {
      entry.internalIds = new Set(result.filter(row => row.type === 'INTERNAL').map(row => row.noticeId));
    }
    return result;
  }).catch(error => {
    if (reads.get(path) === entry) reads.delete(path);
    throw error;
  });
  reads.set(path, entry);
  return entry.promise;
}

function invalidateAfterWrite(path, data) {
  const [resource, id, field] = path.slice(1).split('/');
  for (const key of reads.keys()) {
    const [name, readId] = key.split('?')[0].slice(1).split('/');
    let affected;
    if (key.endsWith('/conversion')) affected = ['accounts','bookings','schedule','class-sessions','parents'].includes(resource);
    else if (resource === 'coaches' && id === 'order') affected = (name === 'coaches' && !readId) || name === 'context';
    else if (resource === 'coaches') affected = (name==='coaches' && (!readId || readId===id)) ||
      ['context','exports','schedule','classes','class-templates','bookings','overview','account-roles'].includes(name);
    else if (resource === 'bookings') affected = ['bookings','overview','accounts','parents','exports','classes','schedule','users'].includes(name);
    else if (['classes','schedule','class-sessions','class-templates'].includes(resource))
      affected=['exports','schedule','classes','class-templates','bookings','overview','accounts','parents'].includes(name);
    else if (resource === 'announcements') affected = name === 'announcements';
    else if (resource === 'manual-notices' || resource === 'internal-trainings') {
      // A date change can move a notice between two cached weeks.
      const entry = reads.get(key);
      affected = (name === 'manual-notices' && (!readId || readId === id)) ||
        (name === 'schedule' && key.includes('includeInternal=1') && (entry.until === Infinity || entry.internalIds?.has(id) ||
          (data?.scheduled && key === weekSchedule(mondayOfWeek(data.draft.date)))));
    }
    else if (resource === 'player-links') {
      const player = new URLSearchParams(key.split('?')[1]).get('playerId');
      affected = (name === 'player-links' && (!player || player === data?.playerId)) ||
        (name === 'parents' && (!readId || readId === encodeURIComponent(data?.playerId)));
    } else if (resource === 'parents' && field === 'profile') {
      const player = new URLSearchParams(key.split('?')[1]).get('playerId');
      affected = (name === 'parents' && (!readId || readId === id)) || (name === 'accounts' && readId === id) ||
        (name === 'player-links' && (!player || encodeURIComponent(player) === id)) ||
        ['users','player-search','registrations','bookings','classes','exports','schedule'].includes(name);
    } else if (resource === 'parents' && field === 'jersey') {
      affected = (name === 'parents' && (!readId || readId === id)) || name === 'player-search' || name === 'registrations';
    } else if(resource==='accounts' && field==='ledger'){
      affected=(name==='accounts' && readId===id)||(name==='parents' && (!readId||readId===id));
    } else if (resource === 'account-roles') {
      affected = name === 'account-roles' || name === 'guardian-search' || name === 'parents';
    } else {
      affected = true;
    }
    if (affected) reads.delete(key);
  }
}

async function write(path, method, payload, idempotent = false) {
  const authorization = token;
  if (!idempotent) return api(path, method, payload);
  // Keep only a digest and the server's request key in tab storage. A lost
  // response can be retried after reload without duplicating a ledger entry.
  const body = new TextEncoder().encode(JSON.stringify([token, path, payload]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  const fingerprint = retryPrefix + Array.from(digest, x => x.toString(16).padStart(2, '0')).join('');
  if (authorization !== token) throw new Error('管理员身份已切换，请重新操作。');
  const key = sessionStorage.getItem(fingerprint) || crypto.randomUUID();
  sessionStorage.setItem(fingerprint, key);
  const result = await api(path, method, { ...payload, requestKey: key });
  sessionStorage.removeItem(fingerprint);
  return result;
}

function login() {
  identity.hidden = true;
  workspace.innerHTML = html`<main class="page-shell signin"><form class="login-card">
    <h1>管理员登录</h1><label class="w-field"><span>管理密码</span>
    <input maxlength="128" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" required></label>
    <p role="alert" class="error" hidden></p><button class="wb" disabled>登录</button>
    </form></main>`.value;
  const form = workspace.querySelector('form');
  const button = form.querySelector('button');
  const error = form.querySelector('.error');
  form.password.oninput = () => { button.disabled = !form.password.value; };
  form.onsubmit = async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = form.password.disabled = true;
    error.hidden = true;
    try {
      const session = await api('/session', 'POST', { password: form.password.value });
      token = session.token;
      sessionStorage.setItem(sessionKey, token);
      render();
    } catch (failure) {
      error.hidden = false;
      error.textContent = failure.message;
      form.password.disabled = button.disabled = false;
      form.password.focus();
    }
  };
}

async function dashboard(ctx) {
  const { today, coaches } = await ctx.api('/context');
  const anchor = ctx.query.get('week') || today;
  const firstDay = mondayOfWeek(anchor) || mondayOfWeek(today);
  const lastDay = addDays(firstDay, 6);
  const currentWeek = firstDay === mondayOfWeek(today);
  const heading = currentWeek ? '本周日程' : '周日程';
  const [classes, queue] = await Promise.all([
    ctx.api(weekSchedule(firstDay)), ctx.api('/overview?queue=1')
  ]);
  const { rows, groups, total } = weeklyAgenda(classes);
  const { applications, bookings: pending } = queue;
  const first = applications.first;
  const task = (name, count, destination, action, note, params = {}) => box(name, html`<div class="task-line">
    <b>${count}</b>${link(action, destination, params)}</div><p class="quiet-text">${note}</p>`);
  const weekLink = (label, offset) => link(label, 'dashboard', { week: addDays(firstDay, offset) }, 'wb outline');
  const controls = html`<nav class="buttons week-controls" aria-label="工作台周次">
    ${weekLink('上一周', -7)}${currentWeek ? html`<span class="week-current" aria-current="date">本周</span>` : link('回到本周', 'dashboard', {}, 'wb outline')}${weekLink('下一周', 7)}
    </nav>`;
  const year = date => date.slice(0, 4);
  const range = (year(firstDay) !== year(today) ? year(firstDay) + '年' : '') + monthDay(firstDay) + ' — ' +
    (year(firstDay) !== year(lastDay) ? year(lastDay) + '年' : '') + monthDay(lastDay);
  const root = ctx.show(html`<div class="dashboard">
    ${title('工作台', link('＋ 新增课程', 'newClass', { date: firstDay > today ? firstDay : today }, 'wb'))}
    <div class="section-head week-head"><h2>${range}</h2>${controls}</div>
    <div class="summary-band"><div><small>大团队训练班次</small><b>${groups.filter(row => row.classKind === 'LARGE').length}</b></div>
    <div><small>课程已占名额</small><b>${groups.reduce((n, row) => n + row.bookedCount, 0)}</b></div>
    <div><small>精品小团课班次</small><b>${groups.filter(row=>row.classKind==='SMALL').length}</b></div></div>
    ${box(html`${heading}<small class="week-total">${total}</small>`, rows.length ? classTable(rows, undefined, true) : empty('这周暂无日程'), link('查看周课表', 'schedule', { date: currentWeek ? today : firstDay }))}
    <div class="split equal">${task('队员注册审核', applications.total + ' 个待审核申请', 'registrations', '去审核', first ? '最早提交于 ' + datetime(first) : '暂无待审核申请')}
    ${task('预约审核', pending.total + ' 笔预约待确认', 'bookings', '去确认', pending.first ? '下一节课于 ' + datetime(pending.first) + ' 开始' : '暂无待确认预约', { view: 'pending' })}</div>
  </div>`);
  const list = root?.querySelector('.table-wrap');
  if (list) {
    list.tabIndex = 0;
    list.setAttribute('role', 'region');
    list.setAttribute('aria-label', heading + '，' + total);
    bindAgenda(ctx, root, rows, firstDay, coaches);
  }
}

function navigate(page, params = {}) {
  const next = href(page, params);
  if (location.hash !== next) location.hash = next;
}

function shell(section, sectionName) {
  if (!workspace.querySelector('.frame')) {
    workspace.innerHTML = html`<div class="frame"><aside aria-label="后台导航">${menu.map(([id, label, icon]) =>
      html`${['announcements','people','exportsPage'].includes(id) ? html`<div class="nav-line"></div>` : ''}
      <a href="${href(id)}" class="nav-item" data-section="${id}">
        <img alt="" src="/wbctraining/admin/icons/${icon}.svg">${label}${id === 'people' ? html`<b class="pending-badge" hidden></b>` : ''}</a>`)}
      </aside><main class="page-shell"><div class="crumb">管理后台 <span>/</span> <bdi></bdi></div>
      <div id="content"><p class="loading">正在加载…</p></div></main></div>`.value;
  }
  const previous = workspace.querySelector('.nav-item.chosen');
  if (previous?.dataset.section === section) return;
  previous?.classList.remove('chosen');
  previous?.removeAttribute('aria-current');
  const selected = workspace.querySelector('[data-section="' + section + '"]');
  selected.classList.add('chosen');
  selected.setAttribute('aria-current', 'page');
  workspace.querySelector('.crumb bdi').textContent = sectionName;
}

async function render({ scheduleDrafts = {} } = {}) {
  const version = ++generation;
  if (!token) return login();
  const [requested, query] = location.hash.slice(1).split('?');
  const page = Object.hasOwn(pages, requested) ? requested : 'dashboard';
  const section = ({ registrations: 'people', playerLinks: 'people', person: 'people', finance: 'people', newClass: 'schedule', classTemplates: 'schedule', classCoaches: 'schedule', conversion: 'schedule',
    editCoach: 'coaches', newBooking: 'bookings', bookingDay: 'bookings' })[page] || page;
  const sectionName = menu.find(([id]) => id === section)[1];
  identity.hidden = false;
  shell(section, sectionName);
  const previous = workspace.querySelector('#content');
  previous.inert = true;
  previous.setAttribute('aria-busy', 'true');
  const content = document.createElement('div');
  content.id = 'content';
  let busy = false;
  const active = () => generation === version;
  const ctx = {
    async api(path, fresh = false) {
      // A user can navigate via the sidebar while a write is still on the wire.
      // Read after it settles so the destination shows the committed state.
      if (pendingWrite) await pendingWrite.catch(() => undefined);
      if (!active()) throw new Error('页面已切换');
      if (fresh) reads.delete(path);
      return read(path);
    },
    download: path => api(path, 'GET', undefined, true),
    async postQuote(path, payload) {
      if (!active()) throw new Error('页面已切换');
      return api(path, 'POST', payload);
    },
    async write(...args) {
      if (!active()) throw new Error('页面已切换');
      invalidateAfterWrite(args[0], args[2]);
      const request = write(...args);
      pendingWrite = request;
      let result;
      try {
        result = await request;
        return result;
      } finally {
        if (pendingWrite === request) {
          invalidateAfterWrite(args[0], args[2]);
          if (result && args[0].startsWith('/manual-notices/')) {
            reads.set(args[0], { until: Date.now() + freshForMs, promise: Promise.resolve(result) });
          }
          pendingWrite = undefined;
        }
      }
    },
    active, notice, navigate, refresh: render, query: new URLSearchParams(query),
    // Preserve unfinished editors during an agenda update, never across navigation or logins.
    scheduleDrafts, refreshAgenda: () => render({ scheduleDrafts }),
    show(markup) {
      if (!active()) return null;
      content.innerHTML = markup.value;
      if (!content.isConnected) previous.replaceWith(content);
      return content;
    },
    async perform(action) {
      if (busy || !active()) return;
      busy = true;
      content.inert = true;
      try { await action(); }
      catch (error) {
        if (active()) {
          notice(error.message);
          if (['CONVERSION_CHANGED','PLAYER_RETURNED', 'PLAYER_PROFILE_CHANGED', 'COACH_ORDER_CHANGED', 'SCHEDULE_CHANGED', 'REGISTRATION_CHANGED', 'ALREADY_PROCESSED', 'ALREADY_CANCELLED', 'TOO_LATE', 'ALREADY_REVERSED'].includes(error.code)) {
            render();
          }
        }
      }
      finally {
        busy = false;
        if (active()) content.inert = false;
      }
    }
  };
  // Share the dashboard queue read. A failed badge never blocks the destination.
  const queue = page === 'registrations' ? null : ctx.api('/overview?queue=1').catch(() => null);
  try { await pages[page](ctx); }
  catch (error) {
    if (!active()) return;
    ctx.show(html`${title(sectionName)}${empty(error.message)}<button type="button" class="wb outline">重新加载</button>`);
    content.querySelector('button').onclick = () => { reads.clear(); render(); };
  }
  const pending = ctx.pendingCount ?? (await queue)?.applications.total;
  if (!active()) return;
  for (const badge of workspace.querySelectorAll('.pending-badge')) {
    badge.hidden = !pending;
    badge.textContent = pending || '';
    badge.setAttribute('aria-label', (pending || 0) + ' 个注册申请待审核');
  }
}
document.querySelector('#logout').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('/session', 'DELETE');
    clearSession();
    history.replaceState(null, '', location.pathname);
    render();
  } catch (error) { notice(error.message); }
  finally { button.disabled = false; }
};
document.addEventListener('visibilitychange', () => { if (document.hidden) reads.clear(); });
window.addEventListener('hashchange', render);
render();
