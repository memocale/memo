// メモのデータ操作と同期の合流（画面や通信に依存しない部分）

export const emptyState = () => ({ version: 1, items: {} });

// 端末の時計がずれていても、後から行った操作が必ず新しくなる時刻
const stamp = (prev = 0) => Math.max(Date.now(), prev + 1);

export const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');

const byOrder = (a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * 親ID(ルートは '') → 子の配列。
 * 親が削除されていれば生きている祖先の下に、同期で親子が輪になった場合は
 * 輪の中の 1 件をルートに出して表示する（データは失わない）。
 */
export function buildTree(state) {
  const items = state.items;
  const parent = new Map();
  for (const item of Object.values(items)) {
    if (item.deleted) continue;
    let p = item.parentId;
    const seen = new Set();
    while (p && items[p]?.deleted && !seen.has(p)) {
      seen.add(p);
      p = items[p].parentId;
    }
    parent.set(item.id, p && items[p] && !items[p].deleted ? p : '');
  }
  for (const start of [...parent.keys()].sort()) {
    const path = [];
    let id = start;
    while (id && !path.includes(id)) {
      path.push(id);
      id = parent.get(id);
    }
    if (id) parent.set(path.slice(path.indexOf(id)).sort()[0], '');
  }
  const tree = new Map();
  for (const [id, p] of parent) {
    if (!tree.has(p)) tree.set(p, []);
    tree.get(p).push(items[id]);
  }
  for (const list of tree.values()) list.sort(byOrder);
  return tree;
}

export function parentOf(tree, id) {
  for (const [p, list] of tree) if (list.some((i) => i.id === id)) return p;
  return '';
}

/**
 * タブ分けより前に作ったもの（kind が無い）に 'memo' か 'plan' を決める。
 * 親子が別のタブに分かれないように、いちばん上の親のカレンダー登録で決める。
 */
function assignKinds(items) {
  for (const item of Object.values(items)) {
    if (item.kind) continue;
    let root = item;
    const seen = new Set();
    while (!root.kind && items[root.parentId] && !seen.has(root.id)) {
      seen.add(root.id);
      root = items[root.parentId];
    }
    item.kind = root.kind || (root.calendar ? 'plan' : 'memo');
  }
}

/** 片方のタブの分だけを取り出す。項目は同じ実体なので、書き換えは元にも反映される */
export function tabView(state, kind) {
  assignKinds(state.items);
  return {
    version: 1,
    items: Object.fromEntries(Object.entries(state.items).filter(([, i]) => i.kind === kind)),
  };
}

/** 画面に見えている順の一覧 [{item, depth, hasChildren}] */
export function visibleRows(state, collapsed = new Set()) {
  const tree = buildTree(state);
  const rows = [];
  const walk = (pid, depth) => {
    for (const item of tree.get(pid) || []) {
      const hasChildren = tree.has(item.id);
      rows.push({ item, depth, hasChildren });
      if (hasChildren && !collapsed.has(item.id)) walk(item.id, depth + 1);
    }
  };
  walk('', 0);
  return rows;
}

/** id を parentId の下の index 番目へ置く。変わるのは原則その 1 件だけ */
export function place(state, id, parentId, index) {
  const tree = buildTree(state);
  // 自分や自分の子孫の下には移せない
  for (let p = parentId; p; p = parentOf(tree, p)) if (p === id) return false;
  const siblings = (tree.get(parentId) || []).filter((i) => i.id !== id);
  const at = Math.max(0, Math.min(index, siblings.length));
  const prev = siblings[at - 1];
  const next = siblings[at];
  let order;
  if (prev && next) order = (prev.order + next.order) / 2;
  else if (prev) order = prev.order + 1;
  else if (next) order = next.order - 1;
  else order = 0;

  const item = state.items[id];
  item.parentId = parentId;
  item.order = order;
  item.posAt = stamp(item.posAt);

  // 間隔が詰まりすぎたら、兄弟全体を振り直す
  if (prev && next && !(order - prev.order > 1e-9 && next.order - order > 1e-9)) {
    siblings.splice(at, 0, item);
    siblings.forEach((s, n) => {
      s.order = n;
      s.posAt = stamp(s.posAt);
    });
  }
  return true;
}

export function addItem(state, text, parentId = '', index = 0) {
  const id = newId();
  const now = Date.now();
  state.items[id] = {
    id, parentId, order: 0, text,
    createdAt: now, textAt: now, posAt: now,
    deleted: false, delAt: 0,
    calendar: null, calAt: 0,
  };
  place(state, id, parentId, index);
  return id;
}

export function setText(state, id, text) {
  const item = state.items[id];
  if (item.text === text) return false;
  item.text = text;
  item.textAt = stamp(item.textAt);
  return true;
}

export function setCalendar(state, id, calendar) {
  const item = state.items[id];
  item.calendar = calendar;
  item.calAt = stamp(item.calAt);
}

function locate(state, id) {
  const tree = buildTree(state);
  const parentId = parentOf(tree, id);
  const siblings = tree.get(parentId) || [];
  return { tree, parentId, siblings, index: siblings.findIndex((i) => i.id === id) };
}

export function moveUp(state, id) {
  const { parentId, index } = locate(state, id);
  return index > 0 && place(state, id, parentId, index - 1);
}

export function moveDown(state, id) {
  const { parentId, siblings, index } = locate(state, id);
  return index < siblings.length - 1 && place(state, id, parentId, index + 1);
}

/** ひとつ上の兄弟の子にする */
export function indent(state, id) {
  const { tree, siblings, index } = locate(state, id);
  if (index <= 0) return false;
  const newParent = siblings[index - 1].id;
  return place(state, id, newParent, (tree.get(newParent) || []).length);
}

/** 親の直後へ出す */
export function outdent(state, id) {
  const { tree, parentId } = locate(state, id);
  if (!parentId) return false;
  const grand = parentOf(tree, parentId);
  const at = (tree.get(grand) || []).findIndex((i) => i.id === parentId);
  return place(state, id, grand, at + 1);
}

/**
 * 選んだ複数のメモをまとめて動かす（name は up / down / outdent / indent）。
 * 親子の両方を選んだときは親だけを動かす（子は一緒についてくる）。
 */
export function moveMany(state, chosen, name) {
  const picked = new Set(chosen);
  const tree = buildTree(state);
  const tops = visibleRows(state).map((r) => r.item.id).filter((id) => {
    if (!picked.has(id)) return false;
    for (let p = parentOf(tree, id); p; p = parentOf(tree, p)) if (picked.has(p)) return false;
    return true;
  });
  const move = { up: moveUp, down: moveDown, outdent, indent }[name];
  // 下へと浅くは、後ろから動かすと並び順が保たれる
  if (name === 'down' || name === 'outdent') tops.reverse();
  let changed = false;
  for (const id of tops) {
    // 端で止まった選択中のメモは追い越さない（その子にもしない）
    const { siblings, index } = locate(state, id);
    const neighbor = name === 'down' ? siblings[index + 1] : name === 'outdent' ? null : siblings[index - 1];
    if (neighbor && tops.includes(neighbor.id)) continue;
    if (move(state, id)) changed = true;
  }
  return changed;
}

/** 子ごと削除し、削除した ID を返す（元に戻す用） */
export function removeTree(state, id) {
  const tree = buildTree(state);
  const ids = [];
  const walk = (i) => {
    ids.push(i);
    for (const c of tree.get(i) || []) walk(c.id);
  };
  walk(id);
  for (const i of ids) {
    const item = state.items[i];
    item.deleted = true;
    item.delAt = stamp(item.delAt);
  }
  return ids;
}

export function undelete(state, ids) {
  for (const id of ids) {
    const item = state.items[id];
    item.deleted = false;
    item.delAt = stamp(item.delAt);
  }
}

// 項目は「本文」「位置」「削除」「カレンダー」を別々に、新しい方を採る
const GROUPS = [
  ['textAt', ['text']],
  ['posAt', ['parentId', 'order']],
  ['delAt', ['deleted']],
  ['calAt', ['calendar']],
];

function mergeItem(a, b) {
  const out = { ...a };
  if (!out.kind && b.kind) out.kind = b.kind;
  for (const [at, keys] of GROUPS) {
    const va = JSON.stringify(keys.map((k) => a[k]));
    const vb = JSON.stringify(keys.map((k) => b[k]));
    // 同時刻なら値の比較で決め、どの端末でも同じ結果にする
    if (b[at] > a[at] || (b[at] === a[at] && vb > va)) {
      out[at] = b[at];
      for (const k of keys) out[k] = b[k];
    }
  }
  return out;
}

export function merge(a, b) {
  const items = { ...a.items };
  for (const [id, item] of Object.entries(b.items)) {
    items[id] = items[id] ? mergeItem(items[id], item) : { ...item };
  }
  return { version: 1, items };
}

export function sameState(a, b) {
  const keys = Object.keys(a.items);
  if (keys.length !== Object.keys(b.items).length) return false;
  return keys.every((id) => {
    const x = a.items[id];
    const y = b.items[id];
    return y && GROUPS.every(([at, ks]) =>
      x[at] === y[at] && ks.every((k) => JSON.stringify(x[k]) === JSON.stringify(y[k])));
  });
}

/** バックアップの内容に戻す。後の同期で巻き戻らないよう、全項目を「今の操作」にする */
export function restoreFrom(current, backup) {
  const out = merge(emptyState(), current);
  const ids = new Set([...Object.keys(out.items), ...Object.keys(backup.items)]);
  for (const id of ids) {
    const cur = out.items[id];
    const old = backup.items[id];
    const item = { ...(old || cur) };
    if (!old) item.deleted = true;
    for (const [at] of GROUPS) item[at] = stamp(Math.max(cur?.[at] || 0, old?.[at] || 0));
    out.items[id] = item;
  }
  return out;
}

export const liveCount = (state) => Object.values(state.items).filter((i) => !i.deleted).length;

/**
 * 読めるテキストにする。1件が「・」で始まる行、階層は全角空白の字下げ。
 * メモ内の2行目以降は、字下げの後に半角空白を1つ置く。
 */
export function toText(state) {
  const memo = linesOf(tabView(state, 'memo'));
  const plan = linesOf(tabView(state, 'plan'));
  // 予定があるときだけ、見出しで分ける
  const lines = plan.length ? ['【メモ】', ...memo, '【予定】', ...plan] : memo;
  return lines.join('\r\n') + '\r\n';
}

function linesOf(state) {
  return visibleRows(state).map(({ item, depth }) => {
    const pad = '　'.repeat(depth);
    const [first, ...rest] = item.text.split('\n');
    return [`${pad}・${first}`, ...rest.map((line) => `${pad} ${line}`)].join('\r\n');
  });
}

/** テキストを読み込む。本文が同じ今のメモがあれば、カレンダーの印などを引き継ぐ */
export function fromText(text, current = emptyState()) {
  const memos = [];
  let kind = null;
  for (const line of text.replace(/^\ufeff/, '').split(/\r\n?|\n/)) {
    if (line === '【メモ】' || line === '【予定】') {
      kind = line === '【予定】' ? 'plan' : 'memo';
      continue;
    }
    const more = /^　* (.*)$/.exec(line);
    if (more && memos.length) {
      memos.at(-1).text += `\n${more[1]}`;
    } else if (line.trim()) {
      const [, pad, body] = /^(\s*)・?(.*)$/.exec(line);
      memos.push({ depth: pad.length, text: body, kind, first: kind !== memos.at(-1)?.kind });
    }
  }
  if (!memos.length || text.includes('\0')) throw new Error('メモが見つかりません');

  const reusable = Object.values(current.items).filter((i) => !i.deleted);
  const out = emptyState();
  const parents = []; // 今いる階層の親 ID
  const counts = new Map();
  for (const memo of memos) {
    if (memo.first) parents.length = 0; // 見出しをまたいで親子にしない
    const depth = Math.min(memo.depth, parents.length);
    const parentId = depth ? parents[depth - 1] : '';
    const order = counts.get(parentId) || 0;
    counts.set(parentId, order + 1);
    const found = reusable.findIndex((i) => i.text === memo.text);
    const old = found < 0 ? null : reusable.splice(found, 1)[0];
    const id = old?.id || newId();
    const now = Date.now();
    out.items[id] = {
      createdAt: now, textAt: now, posAt: now, delAt: 0, calendar: null, calAt: 0,
      ...old,
      id, parentId, order, text: memo.text, deleted: false,
    };
    if (memo.kind) out.items[id].kind = memo.kind;
    parents.length = depth;
    parents.push(id);
  }
  return out;
}

const REPEATS = ['', 'daily', 'weekdays', 'tuethu', 'weekly', 'monthly', 'yearly'];
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`));
const isTime = (v) => v === '' || (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v));
const isZone = (v) => {
  if (v === '') return true;
  try {
    new Intl.DateTimeFormat('ja-JP', { timeZone: v });
    return typeof v === 'string';
  } catch {
    return false;
  }
};

// 予定の各項目の正しい形。合わない項目は捨てる（画面が落ちたり、偽のリンクが出たりしないように）
const CALENDAR_CHECKS = {
  eventId: (v) => typeof v === 'string' && /^[\w-]+$/.test(v),
  link: (v) => typeof v === 'string' && /^https:\/\/(www|calendar)\.google\.com\//.test(v),
  time: isTime,
  endTime: isTime,
  endDate: isDate,
  timeZone: isZone,
  repeat: (v) => REPEATS.includes(v),
  reminders: (v) => v === null || (Array.isArray(v) && v.length <= 5
    && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 40320)),
  location: (v) => typeof v === 'string',
};

/** 日付が壊れた予定は、予定の情報ごと外す（メモの本文は残る） */
function cleanCalendar(calendar) {
  if (!calendar || !isDate(calendar.date)) return null;
  for (const [key, ok] of Object.entries(CALENDAR_CHECKS)) {
    if (key in calendar && !ok(calendar[key])) delete calendar[key];
  }
  return calendar;
}

/** ファイルやドライブから読んだ内容を確認して返す。壊れていれば例外 */
export function parseState(data) {
  const bad = () => new Error('メモのデータではないか、壊れています');
  if (!data || data.version !== 1 || typeof data.items !== 'object' || !data.items) throw bad();
  for (const [id, i] of Object.entries(data.items)) {
    if (!/^[0-9a-f]+$/.test(id) || i?.id !== id || typeof i.text !== 'string'
      || typeof i.parentId !== 'string' || !Number.isFinite(i.order)) throw bad();
    if (i.calendar) i.calendar = cleanCalendar(i.calendar);
  }
  return data;
}
