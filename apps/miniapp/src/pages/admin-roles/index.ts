import type { ManagedCoach } from '../../../../../packages/shared/contracts.js';
import { allowPage } from '../../lib/session';
import { confirmAction, staffApi } from '../../lib/staff';
import { errorMessage } from '../../lib/request';

type Member = { id: string; displayName: string | null; wechatIdHint: string | null; parent: number; admin: number; coachId: string | null };
const roles = [{ id: 'all', label: '全部用户' }, { id: 'coach', label: '教练' },
  { id: 'parent', label: '队员家长' }, { id: 'admin', label: '俱乐部管理员' }];
Page({
  sequence: 0,
  data: { authorized: false, roles, filterIndex: roles.findIndex(role => role.id === 'parent'), query: '', searched: '', page: 1, hasNext: false,
    members: [] as Member[], coaches: [{ id: '', name: '未绑定' }],
    editing: '', parent: false, admin: false, coach: 0, busy: false, loading: true, error: '' },
  onShow() {
    const authorized = allowPage('ADMIN');
    this.setData({ authorized });
    if (authorized) void this.load(this.data.searched, this.data.page);
  },
  onUnload() { this.sequence++; },
  input(event: WechatMiniprogram.Input) { this.setData({ query: event.detail.value }); },
  filter(event: WechatMiniprogram.PickerChange) {
    const index = Number(event.detail.value);
    if (!roles[index] || index === this.data.filterIndex) return;
    this.setData({ filterIndex: index });
    void this.search();
  },
  search() {
    if (!this.data.busy) void this.load(this.data.query.trim(), 1);
  },
  turnPage(event: WechatMiniprogram.TouchEvent) {
    if (this.data.loading || this.data.busy) return;
    const page = this.data.page + Number(event.currentTarget.dataset.step);
    if (page < 1 || (page > this.data.page && !this.data.hasNext)) return;
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    void this.load(this.data.searched, page);
  },
  async load(query: string, page: number) {
    const n = ++this.sequence;
    const path = '/account-roles?role=' + roles[this.data.filterIndex].id + '&page=' + page + '&q=' + encodeURIComponent(query);
    this.setData({ loading: true, error: '', editing: '', searched: query, page });
    try {
      const { rows, hasNext } = await staffApi<{ rows: Member[]; hasNext: boolean }>(path);
      if (this.sequence === n) this.setData({ members: rows, hasNext });
    } catch (e) { if (this.sequence === n) this.setData({ error: errorMessage(e) }); }
    finally { if (this.sequence === n) this.setData({ loading: false }); }
  },
  async edit(event: WechatMiniprogram.TouchEvent) {
    const member = this.data.members.find(m => m.id === event.currentTarget.dataset.id);
    if (!member || this.data.busy) return;
    const sequence = ++this.sequence;
    try {
      const options = await staffApi<ManagedCoach[]>('/coaches');
      if (sequence !== this.sequence) return;
      const coaches = [{ id: '', name: '未绑定' }, ...options.filter(c => c.enabled || c.id === member.coachId)];
      this.setData({ editing: member.id, parent: Boolean(member.parent), admin: Boolean(member.admin), coaches,
        coach: Math.max(0, coaches.findIndex(c => c.id === member.coachId)) });
    } catch (error) { if (sequence === this.sequence) this.setData({ error: errorMessage(error) }); }
  },
  setParent(event: WechatMiniprogram.SwitchChange) { this.setData({ parent: event.detail.value }); },
  setAdmin(event: WechatMiniprogram.SwitchChange) { this.setData({ admin: event.detail.value }); },
  setCoach(event: WechatMiniprogram.PickerChange) { this.setData({ coach: Number(event.detail.value) }); },
  async save() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      if (!await confirmAction('保存角色', '更新后该账户需重新登录。', '保存')) return;
      await staffApi('/account-roles/' + encodeURIComponent(this.data.editing), 'PUT', {
        parent: this.data.parent, admin: this.data.admin, coachId: this.data.coaches[this.data.coach].id || null
      });
      await this.load(this.data.searched, this.data.page);
      wx.showToast({ title: '角色已保存' });
    } catch (e) { wx.showToast({ title: errorMessage(e), icon: 'none' }); }
    finally { this.setData({ busy: false }); }
  }
});
