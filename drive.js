// Google ドライブの「アプリ専用領域」(appDataFolder) との読み書き
import { merge, sameState, parseState, liveCount } from './model.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const MAIN = 'memo.json';
const BACKUP = 'backup-';
export const KEEP_BACKUPS = 30;

export class AuthError extends Error {}

export class Drive {
  /** getToken: 有効なアクセストークンか null を返す関数 */
  constructor(getToken, fetchFn = (...a) => fetch(...a)) {
    this.getToken = getToken;
    this.fetch = fetchFn;
  }

  async request(url, options = {}) {
    const token = this.getToken();
    if (!token) throw new AuthError('ログインが必要です');
    const res = await this.fetch(url, {
      ...options,
      cache: 'no-store',
      headers: { ...options.headers, Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) throw new AuthError('ログインの期限が切れました');
    if (!res.ok) throw new Error(`ドライブとの通信に失敗しました (${res.status})`);
    return res;
  }

  async user() {
    const res = await this.request(`${API}/about?fields=user(permissionId,emailAddress)`);
    return (await res.json()).user;
  }

  async list() {
    const files = [];
    let pageToken = '';
    do {
      const q = new URLSearchParams({
        spaces: 'appDataFolder',
        fields: 'nextPageToken,files(id,name,createdTime,version,appProperties)',
        pageSize: '1000',
      });
      if (pageToken) q.set('pageToken', pageToken);
      const data = await (await this.request(`${API}/files?${q}`)).json();
      files.push(...data.files);
      pageToken = data.nextPageToken;
    } while (pageToken);
    return files;
  }

  async read(id) {
    const res = await this.request(`${API}/files/${id}?alt=media`);
    return parseState(await res.json());
  }

  async create(name, state, appProperties) {
    const boundary = `memo${Date.now()}`;
    const meta = { name, parents: ['appDataFolder'], appProperties };
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(state)}\r\n--${boundary}--`;
    const res = await this.request(`${UPLOAD}/files?uploadType=multipart&fields=id,version`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return res.json();
  }

  async update(id, state) {
    const res = await this.request(`${UPLOAD}/files/${id}?uploadType=media&fields=id,version`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    return res.json();
  }

  async remove(id) {
    await this.request(`${API}/files/${id}`, { method: 'DELETE' });
  }

  /**
   * ドライブと手元を合流させる。
   * 別の端末と同時に書いて片方が上書きされても、各端末が全内容を持っているので
   * 次の同期で足りない分が書き戻される。
   * known: 前回見たドライブ側の版。変化がなく手元も未変更なら読み込まない。
   */
  async sync(local, { known = '', dirty = true } = {}) {
    const files = (await this.list())
      .filter((f) => f.name === MAIN)
      .sort((a, b) => a.createdTime.localeCompare(b.createdTime));
    const versionOf = () => files.map((f) => `${f.id}:${f.version}`).join(',');
    if (!files.length) {
      const made = await this.create(MAIN, local);
      return { state: local, version: `${made.id}:${made.version}` };
    }
    if (!dirty && files.length === 1 && versionOf() === known) return { state: local, version: known };

    const remotes = [];
    for (const f of files) remotes.push(await this.read(f.id));
    const merged = remotes.reduce(merge, local);
    let version = versionOf();
    if (files.length > 1 || !sameState(merged, remotes[0])) {
      const saved = await this.update(files[0].id, merged);
      version = `${saved.id}:${saved.version}`;
      // 端末が同時に初回同期すると 2 個できるので、合流後に余分を消す
      for (const extra of files.slice(1)) await this.remove(extra.id);
    }
    return { state: merged, version };
  }

  async backups() {
    return (await this.list())
      .filter((f) => f.name.startsWith(BACKUP))
      .map((f) => ({
        id: f.id,
        time: f.createdTime,
        count: Number(f.appProperties?.count ?? 0),
        auto: f.appProperties?.auto === '1',
      }))
      .sort((a, b) => b.time.localeCompare(a.time));
  }

  async backup(state, { auto = false } = {}) {
    const name = `${BACKUP}${new Date().toISOString()}.json`;
    await this.create(name, state, { count: String(liveCount(state)), auto: auto ? '1' : '0' });
    for (const old of (await this.backups()).slice(KEEP_BACKUPS)) await this.remove(old.id);
  }
}
