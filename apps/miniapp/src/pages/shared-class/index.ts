import type { CourseLanding } from '../../../../../packages/shared/contracts.js';
import { coursePath, shareKey } from '../../lib/course-share';
import { lessonLabels } from '../../lib/course-card';
import { groupReminder, returnToSchedule } from '../../lib/registration';
import { currentRole, roleRequest, selectWechatRole, signInWechat } from '../../lib/session';
import { errorMessage, RequestError, send } from '../../lib/request';

Page({
  data: {
    loading: true, error: '', retryable: false, busy: false, role: currentRole() || '',
    result: null as CourseLanding | null, labels: null as ReturnType<typeof lessonLabels> | null
  },
  key: '', sequence: 0,
  onLoad(options) { this.key = shareKey(options); },
  onShow() {
    void this.refresh();
  },
  onShareAppMessage() {
    const result = this.data.result;
    // A page snapshot could reveal a member's training plan or booking status.
    const labels = this.data.labels;
    const title = result?.currentWeek && result.course && labels
      ? result.course.title + ' · ' + labels.day + ' ' + labels.when : 'WBC 新课通知';
    return { title, path: coursePath(this.key), imageUrl: '/pages/entry/images/baseball.jpg' };
  },
  onHide() { this.sequence++; },
  onUnload() { this.sequence++; },
  async refresh() {
    const sequence = ++this.sequence;
    const role = currentRole() || '';
    wx.hideShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    this.setData({ loading: true, error: '', retryable: false, result: null, labels: null, role });
    try {
      if (!this.key) {
        this.setData({ error: '课程链接不完整，请查看课表或联系俱乐部管理员。' });
        return;
      }
      const payload = { key: this.key };
      const path = '/api/course-share/open';
      const result = role === 'PARENT' ? await roleRequest<CourseLanding>('PARENT', path, 'POST', payload)
        : await send<CourseLanding>(path, 'POST', payload);
      if (sequence !== this.sequence) return;
      this.setData({ result, labels: result.course ? lessonLabels(result.course) : null });
      if (result.state !== 'CLOSED' && result.state !== 'STARTED') {
        wx.showShareMenu({ menus: ['shareAppMessage'] });
      }
    } catch (error) {
      if (sequence !== this.sequence) return;
      if (role === 'PARENT' && error instanceof RequestError && error.status === 401 && !currentRole()) {
        await this.refresh();
        return;
      }
      this.setData({ error: errorMessage(error), retryable: !(error instanceof RequestError && error.code === 'INVALID_CARD') });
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
