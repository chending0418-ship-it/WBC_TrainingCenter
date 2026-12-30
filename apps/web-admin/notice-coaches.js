import { html, options } from './ui.js';

export function bindNoticeCoaches(ctx, root, choices, selected, update, lock, current) {
  root.innerHTML = html`
    <div class="notice-coach-label"><label for="notice-coach">教练员</label>
      <button type="button" class="txt" data-create-coach>＋ 新增教练</button>
    </div>
    <select id="notice-coach" class="w-select" name="coachId"></select>
    <div class="notice-selection"></div>
    <div class="notice-add-coach" hidden>
      <label class="w-field"><span>新增教练姓名</span>
        <input name="newCoach" maxlength="40" autocomplete="off" placeholder="输入教练姓名">
      </label>
      <div class="secondary">将加入俱乐部教练名单并启用。</div>
      <span class="error" role="alert"></span>
      <div class="buttons"><button type="button" class="txt" data-cancel-coach>取消</button>
        <button type="button" class="wb outline" data-confirm-coach>新增并选中</button></div>
    </div>`.value;
  const get = selector => root.querySelector(selector);
  const select = get('select');
  const box = get('.notice-add-coach');
  const input = get('[name=newCoach]');
  const confirm = get('[data-confirm-coach]');
  const error = get('[role=alert]');
  const selection = get('.notice-selection');
  function draw() {
    const remaining = choices.filter(c => !selected.some(s => s.id === c.id));
    const prompt = remaining.length ? selected.length ? '继续添加教练' : '选择教练（可多选）' :
      choices.length ? '已选择全部教练' : '暂无可选教练';
    select.innerHTML = html`<option value="">${prompt}</option>${options(remaining.map(c => [c.id, c.name]))}`.value;
    select.disabled = !remaining.length;
    selection.innerHTML = html`${selected.map(({ id, name }) => html`
      <button type="button" class="txt" data-remove-coach="${id}" aria-label="移除${name}">${name} <span aria-hidden="true">×</span></button>`)}`.value;
  }
  function add({ id, name }) {
    if (!selected.some(c => c.id === id)) selected.push({ id, name });
    draw();
    update();
  }
  select.onchange = () => {
    const row = choices.find(c => c.id === select.value);
    if (row) add(row);
  };
  selection.onclick = event => {
    const button = event.target.closest('[data-remove-coach]');
    if (!button) return;
    const index = selected.findIndex(c => c.id === button.dataset.removeCoach);
    if (index !== -1) selected.splice(index, 1);
    draw();
    update();
  };
  function hide() {
    box.hidden = true;
    input.value = error.textContent = '';
  }
  get('[data-create-coach]').onclick = () => {
    box.hidden = false;
    input.focus();
  };
  get('[data-cancel-coach]').onclick = hide;
  input.oninput = () => { error.textContent = ''; };
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) confirm.click();
  };
  confirm.onclick = async () => {
    if (confirm.disabled || !current()) return;
    const name = input.value.trim();
    if (!name) {
      error.textContent = '请填写教练姓名。';
      input.focus();
      return;
    }
    const existing = choices.find(c => c.name === name);
    if (existing) {
      error.textContent = '名单中已有同名教练，请从上方选择。';
      return;
    }
    confirm.disabled = true;
    lock(true);
    try {
      const row = await ctx.write('/coaches', 'POST', { name, introduction: '' }, true);
      if (!current()) return;
      choices.push({ id: row.id, name: row.name });
      hide();
      add(row);
    } catch (e) {
      if (current()) error.textContent = e.message;
    } finally {
      confirm.disabled = false;
      lock(false);
    }
  };
  draw();
}
