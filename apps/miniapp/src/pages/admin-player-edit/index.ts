import type { GuardianChoice, ManagedLink, ManagedParent } from '../../../../../packages/shared/contracts.js';
import { localTimestamp } from '../../lib/display';
import { RequestError, errorMessage } from '../../lib/client';
import { changeGuardian, grantGuardian } from '../../lib/guardian';
import { allowPage, readVersion } from '../../lib/session';
import { staffApi } from '../../lib/staff';

Page({
  data: { name: '', birthMonth: '', maxMonth: localTimestamp(Date.now()).slice(0,7), gender: '', genders: ['男','女'], dirty: false, family: null as ManagedParent | null, number: '', guardian: null as GuardianChoice | null, guardians: [] as ManagedLink[],
    loading: true, busy: false, error: '' },
  id: '', sequence: 0,
  onLoad(options) { this.id = options.id || ''; },
  pickedGuardian(event: WechatMiniprogram.CustomEvent<{ guardian: GuardianChoice | null }>) {
    this.setData({ guardian: event.detail.guardian });
  },
  onShow() {
    if (allowPage('ADMIN') && this.id && !this.data.dirty && !this.data.busy &&
        (!this.data.family || !readVersion('/api/admin/parents/' + encodeURIComponent(this.id)))) void this.load();
  },
  onUnload() { this.sequence++; },
  async load() {
    const seq = ++this.sequence;
    this.setData({loading:true});
    try {
      const [family, guardians] = await Promise.all([
        staffApi<ManagedParent>('/parents/' + encodeURIComponent(this.id)),
        staffApi<ManagedLink[]>('/player-links?status=APPROVED&playerId=' + encodeURIComponent(this.id))
      ]);
      if (seq === this.sequence) this.setData({ family, guardians, name: family.childName || '', birthMonth: family.child?.birthMonth || '', gender: family.child?.gender || '', dirty: false, number: family.jerseyNumber || '', loading: false, error: '' });
    } catch (error) {
      if (seq === this.sequence) this.setData({ loading: false, error: errorMessage(error) });
    }
  },
  input(event: WechatMiniprogram.Input) {
    this.setData({ [String(event.currentTarget.dataset.field)]: event.detail.value, dirty: true });
  },
  changeMonth(event: WechatMiniprogram.PickerChange) { this.setData({birthMonth:String(event.detail.value),dirty:true}); },
  changeGender(event: WechatMiniprogram.PickerChange) { this.setData({gender:Number(event.detail.value) === 0 ? 'MALE' : 'FEMALE',dirty:true}); },
  async saveProfile() {
    const {family,busy} = this.data;
    if (busy || !family?.child || family.registrationStatus === 'RETURNED') return;
    const name = this.data.name.trim(), number = this.data.number.trim();
    if (!name) return this.setData({ error: '请填写队员姓名' });
    if (!/^\d{0,4}$/.test(number)) return this.setData({ error: '背号可填 1 至 4 位数字，或留空' });
    const gender = this.data.gender === 'MALE' ? 'MALE' : this.data.gender === 'FEMALE' ? 'FEMALE' : null;
    const child = {name,birthMonth:this.data.birthMonth || null,gender,jerseyNumber:number};
    const previous = {...family.child,jerseyNumber:family.jerseyNumber};
    if (name === previous.name && child.birthMonth === previous.birthMonth && gender === previous.gender && number === (previous.jerseyNumber || ''))
      return this.setData({dirty:false,name,error:''});
    this.setData({ busy:true,error:'' });
    try {
      await staffApi('/parents/' + encodeURIComponent(this.id) + '/profile','PUT',{previous,child});
      this.setData({ family:{...family,childName:name,child:{name,birthMonth:child.birthMonth,gender},jerseyNumber:number || null},
        dirty:false,name,number });
      wx.showToast({ title:'队员资料已保存' });
    } catch (error) {
      if (error instanceof RequestError && ['PLAYER_PROFILE_CHANGED','PLAYER_RETURNED'].includes(error.code)) await this.load();
      this.setData({ error:errorMessage(error) });
    } finally { this.setData({busy:false}); }
  },
  async editLink(event: WechatMiniprogram.TouchEvent) {
    const { family, busy, guardian, guardians } = this.data;
    if (busy || !family || family.registrationStatus === 'RETURNED') return;
    this.setData({ busy: true, error: '' });
    try {
      const key = event.currentTarget.dataset.revision;
      const row = key && guardians.find(item => item.revision === key);
      const changed = key ? row && await changeGuardian(row, 'REMOVED', '解除关联') :
        guardian && await grantGuardian(this.id, family.childName || '', guardian);
      if (changed) {
        this.selectComponent('#guardianSearch')?.reset();
        this.setData({ guardian: null });
        const guardians = await staffApi<ManagedLink[]>('/player-links?status=APPROVED&playerId=' + encodeURIComponent(this.id));
        this.setData({ guardians });
        wx.showToast({ title: '家长关联已更新' });
      }
    } catch (error) { this.setData({ error: errorMessage(error) }); }
    finally { this.setData({ busy: false }); }
  }
});
