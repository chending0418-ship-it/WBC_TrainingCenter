import type { messageBody } from './subscription-config.ts';

export interface MessageClient {
  courseCode?: (key: string, version: 'develop' | 'trial' | 'release') => Promise<string>;
  createActivity?: (openId: string) => Promise<string>;
  token(): Promise<string>;
  invalidate(token: string): void;
  send(token: string, body: ReturnType<typeof messageBody>): Promise<number>;
}

export function wechatMessageClient(appId: string, secret: string, request = fetch, clock = Date.now): MessageClient {
  let cached: { value: string; until: number } | undefined;
  let refreshing: Promise<string> | undefined;
  let forceRefresh = false;

  async function obtain() {
    const response = await request('https://api.weixin.qq.com/cgi-bin/stable_token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ grant_type: 'client_credential', appid: appId, secret, force_refresh: forceRefresh })
    });
    if (!response.ok) throw Error('WeChat token service unavailable');
    const data = await response.json();
    if (typeof data?.access_token !== 'string' || !data.access_token || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw Error('WeChat token service rejected request');
    }
    cached = { value: data.access_token, until: clock() + Math.max(0, data.expires_in - 120) * 1000 };
    forceRefresh = false;
    return cached.value;
  }
  return {
    async token() {
      if (cached && cached.until > clock()) return cached.value;
      refreshing ??= obtain().finally(() => { refreshing = undefined; });
      return refreshing;
    },
    invalidate(token) {
      if (cached?.value === token) { cached = undefined; forceRefresh = true; }
    },
    async courseCode(key, version) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await this.token();
        const url = new URL('https://api.weixin.qq.com/wxa/getwxacodeunlimit');
        url.searchParams.set('access_token', token);
        const response = await request(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ scene: key, page: 'pages/shared-class/index', env_version: version,
            check_path: version === 'release', width: 430 })
        });
        if (!response.ok) break;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > 512 * 1024) break;
        if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return bytes.toString('base64');
        if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return bytes.toString('base64');
        const error = JSON.parse(bytes.toString('utf8'));
        if (![40001, 40014, 42001].includes(Number(error?.errcode))) break;
        this.invalidate(token);
      }
      throw Error('WeChat code unavailable');
    },
    async createActivity(openId) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await this.token();
        const url = new URL('https://api.weixin.qq.com/cgi-bin/message/wxopen/activityid/create');
        url.search = new URLSearchParams({ access_token: token, openid: openId }).toString();
        const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!response.ok) break;
        const data = await response.json();
        if ([40001, 40014, 42001].includes(Number(data?.errcode))) { this.invalidate(token); continue; }
        if (!Number(data?.errcode) && typeof data?.activity_id === 'string' && data.activity_id) return data.activity_id;
        break;
      }
      throw Error('WeChat activity unavailable');
    },
    async send(token, body) {
      const url = new URL('https://api.weixin.qq.com/cgi-bin/message/subscribe/send');
      url.searchParams.set('access_token', token);
      const response = await request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw Error('WeChat send outcome unknown');
      const data = await response.json();
      if (!Number.isSafeInteger(data?.errcode)) throw Error('WeChat send outcome unknown');
      return data.errcode as number;
    }
  };
}
