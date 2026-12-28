import type { CourseCard } from '../../../../../packages/shared/contracts.js';
import { lessonLabels, renderCover, renderPoster } from '../../lib/course-card';
import { openAlbumSetting, savePosterToAlbum, type AlbumFeedback } from '../../lib/poster-album';
import { coursePath } from '../../lib/course-share';
import { allowPage, currentRole } from '../../lib/session';
import { staffApi } from '../../lib/staff';
import { RequestError } from '../../lib/request';

Page({
  data: { title: '', imageUrl: '', notice: '', error: '', poster: '', showingPoster: false, drawing: false, imageError: '',
    saving: false, album: null as AlbumFeedback | null },
  id: '', key: '', ready: false, sequence: 0, expires: 0,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  onLoad(options) { this.id = options.id || ''; },
  onReady() {
    this.ready = true;
    void this.prepare();
  },
  onShow() {
    wx.hideShareMenu({ menus: ['shareAppMessage', 'shareTimeline'] });
    if (this.ready && allowPage('ADMIN') && this.key && Date.now() >= this.expires) void this.prepare();
  },
  onUnload() { this.sequence++; clearTimeout(this.timer); },
  clear() {
    this.sequence++;
    clearTimeout(this.timer);
    this.key = '';
    this.setData({ imageUrl: '', error: '', notice: '', poster: '', showingPoster: false, drawing: false, imageError: '', saving: false, album: null });
  },
  canvas() {
    return new Promise<WechatMiniprogram.Canvas>((resolve, reject) =>
      this.createSelectorQuery().select('#cover').node(result => result?.node ? resolve(result.node as WechatMiniprogram.Canvas) : reject()).exec());
  },
  async prepare() {
    this.clear();
    if (!allowPage('ADMIN')) return;
    const sequence = this.sequence;
    const active = () => sequence === this.sequence && currentRole() === 'ADMIN';
    try {
      const card = await staffApi<CourseCard>('/course-share', 'POST', { id: this.id, mode: 'standard' });
      if (!active()) return;
      const imageUrl = await renderCover(await this.canvas(), card);
      if (!active()) return;
      const labels = lessonLabels(card.course);
      this.key = card.key;
      this.setData({ imageUrl, title: card.currentWeek ? card.course.title + ' · ' + labels.kind : 'WBC 新课通知',
        notice: card.currentWeek ? '' : labels.day + ' ' + labels.when + ' · ' + card.course.title +
          '。非本周课程仅发送通知，家长登录并通过审核后可查看详情。' });
      this.expires = Math.min(Date.now() + 120000, Date.parse(card.course.startsAt));
      this.timer = setTimeout(() => {
        this.clear();
        this.setData({ error: '请重新准备卡片，核对最新余位。' });
      }, Math.max(1, this.expires - Date.now()));
    } catch (error) {
      if (active()) this.setData({ error: error instanceof RequestError ? error.message : '暂时无法准备课程卡片，请稍后重试。' });
    }
  },
  async previewPoster() {
    if (!this.key || this.data.drawing || !allowPage('ADMIN')) return;
    if (this.data.poster) { this.setData({ showingPoster: true }); return; }
    const sequence = this.sequence;
    const active = () => sequence === this.sequence && currentRole() === 'ADMIN';
    this.setData({ drawing: true, imageError: '' });
    try {
      const version = wx.getAccountInfoSync().miniProgram.envVersion;
      const result = await staffApi<Omit<CourseCard, 'key'> & { image: string }>('/course-share/code', 'POST', { key: this.key, version });
      if (!active()) return;
      const poster = await renderPoster(await this.canvas(), { ...result, key: this.key }, result.image);
      if (active()) this.setData({ poster, showingPoster: true });
    } catch (error) {
      if (!active()) return;
      const message = error instanceof RequestError ? error.message : '图片生成失败，请重试或直接分享卡片。';
      if (error instanceof RequestError && [403, 409].includes(error.status)) {
        this.clear();
        this.setData({ error: message });
      } else this.setData({ imageError: message });
    } finally {
      if (active()) this.setData({ drawing: false });
    }
  },
  showCard() { this.setData({ showingPoster: false, album: null }); },
  savePoster() { void this.albumAction(false); },
  albumSettings() { void this.albumAction(true); },
  async albumAction(settings: boolean) {
    const { poster, showingPoster, saving, album } = this.data;
    if (!poster || !showingPoster || saving || !allowPage('ADMIN')) return;
    const setting = settings ? album?.setting : undefined;
    if (settings && !setting) return;
    const sequence = this.sequence;
    this.setData({ saving: true, album: null });
    const feedback = await (setting ? openAlbumSetting(setting) : savePosterToAlbum(poster));
    if (sequence !== this.sequence || currentRole() !== 'ADMIN') return;
    this.setData({ saving: false, album: this.data.showingPoster ? feedback : null });
    if (!feedback) wx.showToast({ title: '已保存到相册', icon: 'success' });
  },
  sharePoster() {
    const path = this.data.poster;
    if (!path || !this.key || !allowPage('ADMIN')) return;
    const preview = () => wx.previewImage({ urls: [path] });
    if (!wx.showShareImageMenu) { preview(); return; }
    wx.showShareImageMenu({ path, needShowEntrance: true, entrancePath: coursePath(this.key),
      fail: error => { if (!error.errMsg.includes('cancel')) preview(); } });
  },
  onShareAppMessage() {
    if (!this.key || !this.data.imageUrl || currentRole() !== 'ADMIN') {
      return { title: 'WBC 训练助手', path: '/pages/entry/index', imageUrl: '/pages/entry/images/baseball.jpg' };
    }
    return { title: this.data.title, imageUrl: this.data.imageUrl, path: coursePath(this.key) };
  },
  back() { wx.navigateBack(); }
});
