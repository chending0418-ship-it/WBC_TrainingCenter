import type { CourseLanding } from '../../../../../packages/shared/contracts.js';
import { lessonLabels } from '../../lib/course-card';
import { groupReminder, returnToSchedule } from '../../lib/registration';
import { currentRole, roleRequest, selectWechatRole, signInWechat } from '../../lib/session';
import { errorMessage, RequestError, send } from '../../lib/request';

Page({
  data: {
    loading: true, error: '', busy: false, role: currentRole() || '',
    result: null as CourseLanding | null, labels: null as ReturnType<typeof lessonLabels> | null
  },
  key: '', ticket: '', sequence: 0,
  onLoad(options) { this.key = options.key || ''; },
  onShow() {
    wx.hideShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    const entry = wx.getEnterOptionsSync?.();
    if (entry?.path === this.route && entry.query?.key) {
      this.key = entry.query.key;
      this.ticket = entry.shareTicket || '';
    }
    void this.refresh();
  },
  onHide() { this.sequence++; },
  onUnload() { this.sequence++; },
  async refresh() {
    const sequence = ++this.sequence;
    const role = currentRole() || '';
    this.setData({ loading: true, error: '', result: null, labels: null, role });
    const invalid = '无法验证这张卡片，请从微信原消息重新打开。';
    try {
      if (!this.ticket || !this.key || !wx.canIUse('authPrivateMessage')) throw new Error(invalid);
      const { code } = await wx.login({});
      if (sequence !== this.sequence) return;
      const { challenge } = await send<{ challenge: string }>('/api/course-share/session', 'POST', { key: this.key, code });
      if (sequence !== this.sequence) return;
      const { valid, encryptedData, iv } = await new Promise<WechatMiniprogram.AuthPrivateMessageSuccessCallbackResult>(
        (resolve, reject) => wx.authPrivateMessage({ shareTicket: this.ticket, success: resolve, fail: reject }));
      if (!valid || !encryptedData || !iv || sequence !== this.sequence) throw new Error(invalid);
      const payload = { challenge, encryptedData, iv };
      const path = '/api/course-share/open';
      const result = role === 'PARENT' ? await roleRequest<CourseLanding>('PARENT', path, 'POST', payload)
        : await send<CourseLanding>(path, 'POST', payload);
      if (sequence !== this.sequence) return;
      this.setData({ result, labels: result.course ? lessonLabels(result.course) : null });
    } catch (error) {
      if (sequence !== this.sequence) return;
      if (role === 'PARENT' && error instanceof RequestError && error.status === 401 && !currentRole()) {
        await this.refresh();
        return;
      }
      this.setData({ error: error instanceof RequestError ? errorMessage(error) : invalid });
    } finally {
      if (sequence === this.sequence) this.setData({ loading: false });
    }
  },
  async login() {
    if (this.data.busy || currentRole()) return;
    this.setData({ busy: true });
    try {
      const identity = await signInWechat();
      const role = identity.roles.includes('PARENT') ? 'PARENT' : identity.roles[0];
      if (!role) throw new Error();
      await selectWechatRole(role, undefined, undefined, true);
      await this.refresh();
    } catch (error) {
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    } finally { this.setData({ busy: false }); }
  },
  book() {
    const result = this.data.result;
    if (this.data.busy || result?.state !== 'OPEN' || !result.member || !result.course) return;
    if (Date.parse(result.course.startsAt) <= Date.now()) { void this.refresh(); return; }
    this.setData({ busy: true });
    returnToSchedule({ ...groupReminder(result.course), startBooking: true });
  },
  home() {
    const role = currentRole();
    if (role === 'PARENT') returnToSchedule(this.data.result?.course ? groupReminder(this.data.result.course) : null);
    else if (role) wx.reLaunch({ url: role === 'ADMIN' ? '/pages/admin/index' : '/pages/coach/index' });
    else wx.reLaunch({ url: '/pages/entry/index' });
  }
});
