import type { CourseCard } from '../../../../../packages/shared/contracts.js';
import { lessonLabels, renderCover } from '../../lib/course-card';
import { allowPage, currentRole } from '../../lib/session';
import { staffApi } from '../../lib/staff';
import { RequestError } from '../../lib/request';

Page({
  data: { title: '', imageUrl: '', notice: '', error: '' },
  id: '', key: '', ready: false, sequence: 0,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  onLoad(options) { this.id = options.id || ''; },
  onReady() {
    this.ready = true;
    void this.prepare();
  },
  onShow() {
    wx.hideShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    if (this.ready) void this.prepare();
  },
  onHide() { this.clear(); },
  onUnload() { this.sequence++; clearTimeout(this.timer); },
  clear() {
    this.sequence++;
    clearTimeout(this.timer);
    this.key = '';
    this.setData({ imageUrl: '', error: '', notice: '' });
  },
  async prepare() {
    this.clear();
    if (!allowPage('ADMIN')) return;
    const sequence = this.sequence;
    const active = () => sequence === this.sequence && currentRole() === 'ADMIN';
    if (!wx.canIUse('getEnterOptionsSync') || !wx.canIUse('updateShareMenu.object.isPrivateMessage') || !wx.canIUse('authPrivateMessage')) {
      this.setData({ error: '当前微信不支持私密卡片，请更新微信后重试。' });
      return;
    }
    try {
      const card = await staffApi<CourseCard>('/course-share', 'POST', { id: this.id });
      if (!active()) return;
      const canvas = await new Promise<WechatMiniprogram.Canvas>((resolve, reject) =>
        this.createSelectorQuery().select('#cover').node(result => result?.node ? resolve(result.node as WechatMiniprogram.Canvas) : reject()).exec());
      const imageUrl = await renderCover(canvas, card);
      if (!active()) return;
      await new Promise<void>((resolve, reject) => wx.updateShareMenu({
        withShareTicket: true, isPrivateMessage: true, activityId: card.activityId,
        success: () => resolve(), fail: reject
      }));
      if (!active()) return;
      const labels = lessonLabels(card.course);
      this.key = card.key;
      this.setData({ imageUrl, title: card.currentWeek ? card.course.title + ' · ' + labels.kind : 'WBC 新课通知',
        notice: card.currentWeek ? '' : labels.day + ' ' + labels.when + ' · ' + card.course.title +
          '。非本周课程仅发送通知，家长登录并通过审核后可查看详情。' });
      this.timer = setTimeout(() => {
        this.clear();
        this.setData({ error: '请重新准备卡片，核对最新余位。' });
      }, Math.min(120000, Math.max(1, Date.parse(card.course.startsAt) - Date.now())));
    } catch (error) {
      if (active()) this.setData({ error: error instanceof RequestError ? error.message : '课程已保存，暂时无法准备私密卡片，请稍后重试。' });
    }
  },
  onShareAppMessage(event) {
    if (event.from !== 'button' || !this.key || !this.data.imageUrl || currentRole() !== 'ADMIN') {
      throw new Error('请先准备私密卡片');
    }
    return { title: this.data.title, imageUrl: this.data.imageUrl, path: '/pages/shared-class/index?key=' + this.key };
  },
  back() { wx.navigateBack(); }
});
