// Google ログイン（アクセストークン）と Google カレンダー登録
import { CLIENT_ID } from './config.js';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
export const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const KEY = 'memo.token';

export const configured = () => CLIENT_ID.endsWith('.apps.googleusercontent.com');

// トークンは持ち主のアカウント ID と一緒に保存し、別のアカウントの操作には使わない
function saved(owner) {
  try {
    const t = JSON.parse(localStorage.getItem(KEY));
    return t && owner && t.owner === owner && t.expires > Date.now() ? t : null;
  } catch {
    return null;
  }
}

export const getToken = (owner) => saved(owner)?.token ?? null;
export const hasScope = (scope, owner) => !!saved(owner)?.scope.split(' ').includes(scope);
export const saveToken = (token, owner) => localStorage.setItem(KEY, JSON.stringify({ ...token, owner }));
export const forgetToken = () => localStorage.removeItem(KEY);

export function ready() {
  return !!window.google?.accounts?.oauth2;
}

/**
 * 許可画面（ポップアップ）を開いてトークンを取る（保存は saveToken で行う）。
 * hint（メールアドレス）がなければ、アカウントを選ぶ画面を必ず出す。
 * ブラウザの制限で、必ずボタンを押した直後に呼ぶこと。
 */
export function signIn(scopes, hint) {
  return new Promise((resolve, reject) => {
    if (!configured()) return reject(new Error('config.js にクライアント ID が設定されていません'));
    if (!ready()) return reject(new Error('Google に接続できません。通信を確認して、もう一度お試しください'));
    const client = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: scopes.join(' '),
      login_hint: hint || undefined,
      prompt: hint ? '' : 'select_account',
      callback: (res) => {
        if (res.error) return reject(new Error('許可されませんでした'));
        if (!google.accounts.oauth2.hasGrantedAllScopes(res, ...scopes)) {
          return reject(new Error('許可画面で、すべての項目にチェックを入れてください'));
        }
        resolve({
          token: res.access_token,
          scope: res.scope,
          expires: Date.now() + (Number(res.expires_in) - 60) * 1000,
        });
      },
      error_callback: () => reject(new Error('ログイン画面が閉じられたか、開けませんでした')),
    });
    client.requestAccessToken();
  });
}


/** date: 'YYYY-MM-DD'、time: 'HH:MM'（空なら終日）、minutes: 長さ */
const RRULES = {
  daily: 'FREQ=DAILY',
  weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
  tuethu: 'FREQ=WEEKLY;BYDAY=TU,TH',
  weekly: 'FREQ=WEEKLY',
  monthly: 'FREQ=MONTHLY',
  yearly: 'FREQ=YEARLY',
};

export function buildEvent({ text, date, time, endDate, endTime, important, location, repeat, reminders, timeZone }) {
  const [summary, ...rest] = text.trim().split('\n');
  const event = { summary: summary.slice(0, 200), description: rest.join('\n').trim() };
  // 重要は赤（カレンダーの色「トマト」）で登録する
  if (important) event.colorId = '11';
  if (location) event.location = location;
  if (repeat) event.recurrence = [`RRULE:${RRULES[repeat]}`];
  // 通知の指定が無い（null）ときは、カレンダー側の設定に任せる
  if (reminders) event.reminders = { useDefault: false, overrides: reminders.map((minutes) => ({ method: 'popup', minutes })) };
  if (!time) {
    const next = new Date(`${endDate || date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return { ...event, start: { date }, end: { date: next.toISOString().slice(0, 10) } };
  }
  return {
    ...event,
    start: { dateTime: `${date}T${time}:00`, timeZone },
    end: { dateTime: `${endDate || date}T${endTime}:00`, timeZone },
  };
}

/** 予定が削除されていれば true、残っていれば false、確認できなければ null */
export async function eventRemoved(eventId, owner) {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
    cache: 'no-store',
    headers: { Authorization: `Bearer ${getToken(owner)}` },
  });
  if (res.status === 404 || res.status === 410) return true;
  if (!res.ok) return null;
  return (await res.json()).status === 'cancelled';
}

/** 予定を削除する。消えていれば（元から無い場合も）true */
export async function deleteEvent(eventId, owner) {
  const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${getToken(owner)}` },
  });
  return res.ok || res.status === 404 || res.status === 410;
}

/** 登録済みの予定を書き換える内容。終日と時刻指定を切り替えても、前の指定が残らないようにする */
export function buildPatch(input, previous) {
  const event = buildEvent(input);
  for (const side of ['start', 'end']) event[side] = { date: null, dateTime: null, timeZone: null, ...event[side] };
  // 重要を外したときだけ色を戻す（カレンダー側で付けた色は消さない）
  if (!input.important && previous?.important) event.colorId = null;
  if (!input.location && previous?.location) event.location = '';
  if (!input.repeat && previous?.repeat) event.recurrence = [];
  return event;
}

/** previous（登録済みの予定）があれば書き換え、無いか削除されていれば新しく登録する */
export async function saveEvent(input, owner, previous) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const full = { timeZone, ...input };
  const send = async (method, id, body) => {
    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events${id}`, {
      method,
      headers: { Authorization: `Bearer ${getToken(owner)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      forgetToken();
      throw new Error('ログインの期限が切れました。もう一度ボタンを押してください');
    }
    return res;
  };
  let res = null;
  let data = null;
  let updated = false;
  if (previous?.eventId && !previous.removed) {
    res = await send('PATCH', `/${encodeURIComponent(previous.eventId)}`, buildPatch(full, previous));
    if (res.ok) data = await res.json();
    else if (res.status !== 404 && res.status !== 410) throw new Error(`カレンダーを更新できませんでした (${res.status})`);
    updated = !!data && data.status !== 'cancelled';
  }
  if (!updated) {
    res = await send('POST', '', buildEvent(full));
    if (!res.ok) throw new Error(`カレンダーに登録できませんでした (${res.status})`);
    data = await res.json();
  }
  return {
    updated,
    calendar: {
      eventId: data.id, link: data.htmlLink, date: input.date,
      time: input.time || '', endDate: input.endDate || input.date, endTime: input.time ? input.endTime : '',
      important: !!input.important, done: !!input.done, location: input.location || '',
      timeZone: full.timeZone, repeat: input.repeat || '', reminders: input.reminders ?? null,
    },
  };
}
