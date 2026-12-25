import * as M from './model.js';
import * as G from './google.js';
import { Drive, AuthError } from './drive.js';

const $ = (sel) => document.querySelector(sel);
const DAY = 24 * 60 * 60 * 1000;

const readJson = (key) => {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
};

// ---- 保存（アカウントごとに分け、別の人のメモと混ざらないようにする） ----
let account = readJson('memo.account'); // {id, email} または null
let signedOut = !account;
const keyFor = (name) => `memo.${name}.${account?.id ?? 'local'}`;
let state;
let meta; // {dirty, version, lastBackup}
let collapsed;

function load() {
  const raw = localStorage.getItem(keyFor('data'));
  state = raw ? M.parseState(JSON.parse(raw)) : M.emptyState();
  meta = readJson(keyFor('meta')) || { dirty: false, version: '', lastBackup: 0 };
  collapsed = new Set(readJson(keyFor('collapsed')) || []);
}

function store() {
  try {
    localStorage.setItem(keyFor('data'), JSON.stringify(state));
    localStorage.setItem(keyFor('meta'), JSON.stringify(meta));
    localStorage.setItem(keyFor('collapsed'), JSON.stringify([...collapsed]));
  } catch {
    toast('この端末に保存できません。空き容量を確認してください');
  }
}

let changes = 0;
function changed() {
  changes += 1;
  meta.dirty = true;
  store();
  render();
  scheduleSync(2000);
}

// ---- 表示 ----
let selected = null;
let editing = null; // {id, isNew}
let dragging = false;
let tab = localStorage.getItem('memo.tab') === 'plan' ? 'plan' : 'memo';
/** 表示中のタブの分だけ */
const view = () => M.tabView(state, tab);

function addItem(text, parentId, index) {
  const shown = view();
  const id = M.addItem(shown, text, parentId, index);
  state.items[id] = shown.items[id];
  state.items[id].kind = tab;
  return id;
}
let multi = null; // 複数選択中は、選んだメモの ID の Set

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function render() {
  if (dragging) return;
  const kept = editing && readEditor();
  if (editing && (!state.items[editing.id] || state.items[editing.id].deleted)) editing = null;
  if (selected && (!state.items[selected] || state.items[selected].deleted)) selected = null;

  const marked = multi ? markedIds() : null;
  if (multi && !multi.size) multi = null;
  const rows = M.visibleRows(view(), collapsed);
  const nodes = rows.map(({ item, depth, hasChildren }) => {
    const li = el('li', { className: `row${item.id === selected ? ' selected' : ''}` });
    li.dataset.id = item.id;
    // 親を選ぶと子も一緒に消えるので、子にも印を付ける
    if (multi?.has(item.id)) li.classList.add('selected');
    else if (multi && marked.has(item.id)) li.classList.add('included');
    li.style.marginLeft = `${Math.min(depth, 12) * 22}px`;
    li.append(el('button', { type: 'button', className: 'handle', textContent: '⠿', title: 'ドラッグして移動' }));
    li.append(el('button', {
      type: 'button',
      className: 'toggle',
      textContent: hasChildren ? (collapsed.has(item.id) ? '▸' : '▾') : '・',
      disabled: !hasChildren,
      ariaLabel: '子メモの開閉',
    }));
    // 1行目がタイトル、2行目以降が内容
    const [title, ...rest] = item.text.split('\n');
    const body = rest.join('\n');
    const open = !multi && item.id === selected;
    if (editing?.id === item.id) {
      li.append(makeEditor(kept?.title ?? title, kept?.body ?? body));
    } else {
      const text = el('div', { className: 'text' }, el('div', { className: 'title', textContent: title }));
      if (open && body.trim()) text.append(el('div', { className: 'body', textContent: body }));
      if (open) li.classList.add('open');
      li.append(text);
    }
    if (item.calendar) {
      const [, m, d] = item.calendar.date.split('-').map(Number);
      const { removed, important, done, repeat, time, endDate, endTime } = item.calendar;
      const [, em, ed] = (endDate || item.calendar.date).split('-').map(Number);
      const last = em === m && ed === d ? '' : `${em}/${ed} `; // 日をまたぐ予定
      li.append(el('button', {
        type: 'button',
        className: `mark${removed ? ' removed' : ''}${important ? ' important' : ''}`,
        textContent: `${done ? '✓' : ''}📅${m}/${d}${time ? ` ${time}` : ''}${time && endTime ? `–${last}${endTime}` : last && `–${last.trim()}`}${repeat ? ' 🔁' : ''}`,
        title: removed ? 'カレンダーで削除されています' : '',
      }));
    }
    if (!multi && item.id === selected && !editing) {
      li.append(el('button', { type: 'button', className: 'close', textContent: '▲', title: '閉じる', ariaLabel: '閉じる' }));
    }
    return li;
  });

  // 作り直しで外れる入力欄の blur を編集終了と扱わないよう、先に印を外す
  const old = document.querySelector('.row .editor');
  const holder = editing;
  if (old) editing = null;
  $('#list').replaceChildren(...nodes);
  editing = holder;

  $('#empty').hidden = rows.length > 0;
  $('#empty').textContent = tab === 'plan' ? '予定はまだありません' : 'メモはまだありません';
  document.body.classList.toggle('plan-tab', tab === 'plan');
  for (const b of document.querySelectorAll('#tabs button')) b.ariaSelected = String(b.dataset.tab === tab);
  $('#toolbar').hidden = !multi && (!selected || !!editing);
  $('#toolbar').classList.toggle('multi', !!multi);
  $('#list').classList.toggle('multi', !!multi);
  if (multi) $('#multiCount').textContent = `${marked.size}件選択`;
  const editor = document.querySelector('.row .editor');
  if (editor) {
    const box = editor.querySelector(`.edit-${kept?.field || editing.field}`);
    box.focus();
    if (kept) box.setSelectionRange(kept.start, kept.end);
    else box.setSelectionRange(box.value.length, box.value.length);
  }
}

function makeEditor(title, body) {
  const head = el('input', { className: 'edit-title', value: title, placeholder: 'タイトル', ariaLabel: 'タイトル' });
  const main = el('textarea', { className: 'edit-body', value: body, rows: 2, placeholder: '内容', ariaLabel: '内容' });
  const editor = el('div', { className: 'editor' }, head, main);
  editor.addEventListener('keydown', onEditKey);
  // タイトルと内容の間を移るだけなら、編集は終わらせない
  editor.addEventListener('focusout', (e) => {
    if (editor.isConnected && !editor.contains(e.relatedTarget)) finishEdit();
  });
  return editor;
}

function readEditor() {
  const editor = document.querySelector('.row .editor');
  if (!editor) return null;
  const head = editor.querySelector('.edit-title');
  const main = editor.querySelector('.edit-body');
  const box = document.activeElement === main ? main : head;
  return {
    title: head.value, body: main.value,
    field: box === main ? 'body' : 'title', start: box.selectionStart, end: box.selectionEnd,
  };
}

let toastTimer;
function toast(text, actionLabel, action) {
  clearTimeout(toastTimer);
  $('#toastText').textContent = text;
  const btn = $('#toastAction');
  btn.hidden = !action;
  btn.textContent = actionLabel || '';
  btn.onclick = () => { $('#toast').hidden = true; action(); };
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 6000);
}

// ---- 編集 ----
function startEdit(id, isNew = false, field = 'title') {
  selected = id;
  editing = { id, isNew, field };
  // 入力中に閉じられても、次の起動で空のメモを片づけられるように覚えておく
  if (isNew) localStorage.setItem('memo.pending', id);
  render();
}

/** 入力内容を確定する。空のメモは残さない（子があるものは元の本文のまま） */
function finishEdit(cancel = false) {
  if (!editing) return;
  const { id, isNew } = editing;
  const input = readEditor();
  const title = input?.title.trim() ?? '';
  const body = input?.body.trimEnd() ?? '';
  // タイトルが空なら、内容の1行目がタイトルになる
  const text = !title ? body.trim() : body ? `${title}\n${body}` : title;
  editing = null;
  localStorage.removeItem('memo.pending');
  const hasChildren = M.buildTree(state).has(id);
  if ((isNew && (cancel || !text)) && !hasChildren) {
    M.removeTree(state, id);
    selected = null;
    changed();
  } else if (!cancel && text && M.setText(state, id, text)) {
    changed();
  } else {
    render();
  }
}

function onEditKey(e) {
  if (e.isComposing) return; // 日本語変換の確定 Enter は無視
  const box = e.target;
  if (e.key === 'Escape') {
    e.preventDefault();
    finishEdit(true);
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    finishEdit();
  } else if (e.key === 'Enter' && box.matches('.edit-title')) {
    e.preventDefault();
    // PC の Enter は次のメモを追加。Shift+Enter とスマホは内容の欄へ
    if (e.shiftKey || !matchMedia('(pointer: fine)').matches) {
      box.nextElementSibling.focus();
      return;
    }
    const { id, isNew } = editing;
    const empty = !box.value.trim() && !box.nextElementSibling.value.trim();
    finishEdit();
    if (!(isNew && empty)) addBelow(id);
  } else if (e.key === 'Tab') {
    e.preventDefault();
    act(e.shiftKey ? 'outdent' : 'indent');
  }
}

function addBelow(id) {
  const tree = M.buildTree(view());
  const parent = M.parentOf(tree, id);
  const at = tree.get(parent).findIndex((i) => i.id === id);
  const fresh = addItem('', parent, at + 1);
  changed();
  startEdit(fresh, true);
}

// ---- 複数選択 ----
/** 選んだメモと、一緒に消える子メモの ID */
function markedIds() {
  const tree = M.buildTree(state);
  const out = new Set();
  const walk = (id) => {
    out.add(id);
    for (const child of tree.get(id) || []) walk(child.id);
  };
  for (const id of multi) {
    if (state.items[id] && !state.items[id].deleted) walk(id);
    else multi.delete(id); // 同期で消えたもの
  }
  return out;
}

// PC 用: Ctrl（⌘）+クリックで1件ずつ、Shift+クリックで範囲をまとめて選ぶ
let anchor = null; // 範囲選択の始点

function pickWithKey(id, range) {
  finishEdit();
  const from = multi ? anchor : selected;
  multi ??= new Set(selected ? [selected] : []);
  if (range && from) {
    const ids = [...document.querySelectorAll('#list .row')].map((r) => r.dataset.id);
    const a = ids.indexOf(from);
    const b = ids.indexOf(id);
    if (a >= 0) for (const i of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) multi.add(i);
    else multi.add(id);
    anchor = a >= 0 ? from : id;
  } else {
    if (multi.has(id)) multi.delete(id); else multi.add(id);
    anchor = id;
  }
  selected = null;
  render();
}

// Shift+クリックで文字が選択されないようにする
$('#list').addEventListener('mousedown', (e) => {
  if (e.shiftKey && !e.target.closest('.editor')) e.preventDefault();
});

function exitMulti() {
  multi = null;
  render();
}

function moveMulti(name) {
  if (!M.moveMany(view(), multi, name)) return;
  for (const id of multi) expandAncestors(id);
  changed();
}

function deleteMulti() {
  const ids = [];
  for (const id of multi) if (!state.items[id].deleted) ids.push(...M.removeTree(state, id));
  multi = null;
  deleted(ids);
}

function deleted(ids) {
  // カレンダーに登録してある予定は、そちらも消す（復元や読み込みで消えたものは対象にしない）
  const events = ids.filter((id) => {
    const cal = state.items[id].calendar;
    return cal?.eventId && !cal.removed;
  });
  const request = (on) => {
    for (const id of events) M.setCalendar(state, id, { ...state.items[id].calendar, deleteRequested: on });
  };
  request(true);
  selected = null;
  changed();
  toast(`${ids.length}件削除しました${events.length ? '（カレンダーの予定も削除します）' : ''}`, '元に戻す', () => {
    M.undelete(state, ids);
    request(false);
    changed();
  });
  // 「元に戻す」が出ている間は待ってから消す
  if (events.length) setTimeout(deleteCalendarEvents, UNDO_WAIT);
}

// 長押し（0.5秒）で選択モードに入る。指が動いたら（スクロール）取り消す
let pressTimer = null;
let pressStart = null;
let longPressed = false;
let ignoreClickUntil = 0;

function cancelPress() {
  clearTimeout(pressTimer);
  pressTimer = null;
}

$('#list').addEventListener('pointerdown', (e) => {
  cancelPress();
  longPressed = false;
  const row = e.target.closest('.row');
  if (!row || e.button !== 0 || e.target.closest('.editor, .handle, .toggle')) return;
  const { id } = row.dataset;
  pressStart = [e.clientX, e.clientY];
  pressTimer = setTimeout(() => {
    longPressed = true;
    finishEdit();
    if (!state.items[id] || state.items[id].deleted) return;
    multi ??= new Set();
    multi.add(id);
    anchor = id;
    selected = null;
    navigator.vibrate?.(30);
    render();
  }, 500);
});
addEventListener('pointermove', (e) => {
  if (pressTimer && Math.hypot(e.clientX - pressStart[0], e.clientY - pressStart[1]) > 8) cancelPress();
});
addEventListener('pointerup', () => {
  cancelPress();
  // 長押しで指を離したときのクリックは無視する
  if (longPressed) ignoreClickUntil = Date.now() + 400;
  longPressed = false;
});
addEventListener('pointercancel', cancelPress);
// 長押しでブラウザのメニューが出ないようにする
$('#list').addEventListener('contextmenu', (e) => {
  if ((pressTimer || longPressed || multi) && !e.target.closest('.editor')) e.preventDefault();
});

// ---- 操作 ----
const moves = { up: M.moveUp, down: M.moveDown, indent: M.indent, outdent: M.outdent };

function act(name) {
  const id = selected;
  if (!id) return;
  if (moves[name]) {
    if (!moves[name](view(), id)) return;
    expandAncestors(id);
    changed();
    document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  } else if (name === 'edit') {
    startEdit(id);
  } else if (name === 'child') {
    collapsed.delete(id);
    const fresh = addItem('', id, (M.buildTree(view()).get(id) || []).length);
    changed();
    startEdit(fresh, true);
  } else if (name === 'calendar') {
    openCalendar(id);
  } else if (name === 'delete') {
    deleted(M.removeTree(state, id));
  }
}

function expandAncestors(id) {
  const tree = M.buildTree(state);
  for (let p = M.parentOf(tree, id); p; p = M.parentOf(tree, p)) collapsed.delete(p);
}

$('#list').addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (!row || e.target.closest('.editor, .handle')) return;
  const { id } = row.dataset;
  if (Date.now() < ignoreClickUntil) return;
  if ((e.ctrlKey || e.metaKey || e.shiftKey) && !e.target.closest('.toggle')) {
    pickWithKey(id, e.shiftKey);
  } else if (multi && !e.target.closest('.toggle')) {
    if (multi.has(id)) multi.delete(id); else multi.add(id);
    render();
  } else if (e.target.closest('.toggle')) {
    if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
    store();
    render();
  } else if (e.target.closest('.mark')) {
    openCalendar(id);
  } else if (e.target.closest('.close')) {
    selected = null;
    render();
  } else if (selected === id) {
    startEdit(id, false, e.target.closest('.body') ? 'body' : 'title');
  } else {
    finishEdit();
    selected = id;
    render();
  }
});

// メモ以外の余白を押すと選択を外す（次の追加は一番上になる）
document.addEventListener('click', (e) => {
  if (!selected || editing || !e.target.isConnected) return;
  if (e.target.closest('.row, header, #tabs, #menu, #addForm, #toolbar, #toast, dialog, input, a')) return;
  selected = null;
  render();
});

// ツールバーを押しても入力欄からフォーカスが移らないようにする
$('#toolbar').addEventListener('pointerdown', (e) => e.preventDefault());
$('#toolbar').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (!multi) act(button.dataset.act);
  else if (button.dataset.act === 'delete') deleteMulti();
  else if (button.dataset.act === 'cancel') exitMulti();
  else moveMulti(button.dataset.act);
});

document.addEventListener('keydown', (e) => {
  if (e.isComposing || editing || document.querySelector('dialog[open]')) return;
  if (e.target.closest('textarea, input, select')) return;
  if (e.target.closest('button') && (e.key === 'Enter' || e.key === ' ')) return;
  if (multi) {
    if (e.key === 'Escape') exitMulti();
    else if (e.key === 'Delete') deleteMulti();
    else {
      const name = e.altKey && e.key === 'ArrowUp' ? 'up'
        : e.altKey && e.key === 'ArrowDown' ? 'down'
          : e.key === 'Tab' ? (e.shiftKey ? 'outdent' : 'indent') : null;
      if (name) {
        e.preventDefault();
        moveMulti(name);
      }
    }
    return;
  }
  const rows = M.visibleRows(view(), collapsed);
  const at = rows.findIndex((r) => r.item.id === selected);
  const arrow = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
  let name = null;
  if (arrow && e.altKey) name = arrow < 0 ? 'up' : 'down';
  else if (arrow && rows.length) {
    selected = rows[Math.max(0, Math.min(rows.length - 1, at + arrow))].item.id;
    render();
    document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
    e.preventDefault();
    return;
  } else if (e.key === 'Tab' && selected) name = e.shiftKey ? 'outdent' : 'indent';
  else if (e.key === 'Enter' && selected) name = 'edit';
  else if (e.key === 'Delete' && selected) name = 'delete';
  else if (e.key === 'Escape') { selected = null; render(); return; }
  if (name) {
    e.preventDefault();
    act(name);
  }
});

// ---- ドラッグで並べ替え（上下で位置、左右で階層） ----
$('#list').addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('.handle');
  if (!handle || e.button !== 0 || multi) return;
  e.preventDefault();
  finishEdit();
  const id = handle.parentElement.dataset.id;
  selected = id;
  render();

  const rows = M.visibleRows(view(), collapsed);
  const start = rows.findIndex((r) => r.item.id === id);
  let end = start + 1;
  while (end < rows.length && rows[end].depth > rows[start].depth) end += 1;
  const moving = new Set(rows.slice(start, end).map((r) => r.item.id));
  const rest = rows.filter((r) => !moving.has(r.item.id));
  const elements = new Map([...$('#list').children].map((n) => [n.dataset.id, n]));
  moving.forEach((m) => elements.get(m).classList.add('dragging'));
  $('#list').classList.add('sorting'); // 並べ替え中は内容をたたむ
  dragging = true;

  const startX = e.clientX;
  let x = e.clientX;
  let y = e.clientY;
  let target = null;
  let moved = false;

  const update = () => {
    let at = rest.findIndex((r) => {
      const box = elements.get(r.item.id).getBoundingClientRect();
      return y < box.top + box.height / 2;
    });
    if (at < 0) at = rest.length;
    const prev = rest[at - 1];
    const next = rest[at];
    const wanted = rows[start].depth + Math.round((x - startX) / 22);
    const depth = Math.max(next ? next.depth : 0, Math.min(wanted, prev ? prev.depth + 1 : 0));
    target = { at, depth };

    const listBox = $('#list').getBoundingClientRect();
    const top = next ? elements.get(next.item.id).getBoundingClientRect().top - 3
      : prev ? elements.get(prev.item.id).getBoundingClientRect().bottom + 1 : listBox.top;
    const line = $('#dropLine');
    const left = listBox.left + 12 + Math.min(depth, 12) * 22;
    Object.assign(line.style, { top: `${top}px`, left: `${left}px`, width: `${listBox.right - 12 - left}px` });
    line.hidden = false;
  };

  // 画面の端に近づけたら自動でスクロール
  const scroller = setInterval(() => {
    if (!moved) return;
    const speed = y < 110 ? -10 : y > innerHeight - 70 ? 10 : 0;
    if (speed) { scrollBy(0, speed); update(); }
  }, 30);

  const onMove = (ev) => {
    x = ev.clientX;
    y = ev.clientY;
    if (!moved && Math.hypot(x - startX, y - e.clientY) < 5) return;
    moved = true;
    update();
  };

  const onUp = (ev) => {
    clearInterval(scroller);
    removeEventListener('pointermove', onMove);
    removeEventListener('pointerup', onUp);
    removeEventListener('pointercancel', onUp);
    $('#dropLine').hidden = true;
    dragging = false;
    $('#list').classList.remove('sorting');
    if (ev.type === 'pointerup' && moved && target && state.items[id] && !state.items[id].deleted) {
      let parentId = '';
      let i = target.at - 1;
      if (target.depth > 0) {
        while (rest[i].depth >= target.depth) i -= 1;
        parentId = rest[i].item.id;
        collapsed.delete(parentId);
      }
      const tree = M.buildTree(view());
      const siblings = (tree.get(parentId) || []).filter((s) => s.id !== id);
      // 直前にある同じ階層のメモの後ろに入れる
      let after = -1;
      for (let j = target.at - 1; j >= 0 && rest[j].depth >= target.depth; j -= 1) {
        if (rest[j].depth === target.depth) {
          after = siblings.findIndex((s) => s.id === rest[j].item.id);
          break;
        }
      }
      if (M.place(view(), id, parentId, after + 1)) {
        changed();
        return;
      }
    }
    render();
  };

  addEventListener('pointermove', onMove);
  addEventListener('pointerup', onUp);
  addEventListener('pointercancel', onUp);
});

// ---- 追加 ----
$('#addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#addText').value.trim();
  if (!text) return;
  finishEdit();
  multi = null;
  // 選択中のメモがあれば同じ階層のすぐ下へ、なければ一番上へ
  let parent = '';
  let at = 0;
  if (selected && state.items[selected] && !state.items[selected].deleted) {
    const tree = M.buildTree(view());
    parent = M.parentOf(tree, selected);
    at = tree.get(parent).findIndex((i) => i.id === selected) + 1;
  }
  const id = addItem(text, parent, at);
  $('#addText').value = '';
  selected = id; // 続けて追加すると、その下に並ぶ
  expandAncestors(id);
  changed();
  document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  if ($('#addCal').ariaPressed === 'true') {
    $('#addCal').ariaPressed = 'false';
    openCalendar(id);
  }
});

$('#tabs').addEventListener('click', (e) => {
  const next = e.target.closest('button')?.dataset.tab;
  if (!next || next === tab) return;
  finishEdit();
  tab = next;
  localStorage.setItem('memo.tab', tab);
  selected = null;
  multi = null;
  $('#addCal').ariaPressed = 'false';
  render();
});

$('#addText').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.shiftKey || !matchMedia('(pointer: fine)').matches) return;
  e.preventDefault();
  $('#addForm').requestSubmit();
});

$('#addCal').addEventListener('click', () => {
  const on = $('#addCal').ariaPressed !== 'true';
  $('#addCal').ariaPressed = String(on);
  if (on) toast('「追加」を押すと、続けてカレンダー登録の画面が開きます');
});

// ---- カレンダー ----
let calId = null;
let calExtra = null; // {timeZone, repeat, reminders}
let calStart = null; // 直前の開始日時。開始を変えたら終了も同じだけずらす

const WEEKDAYS = '日月火水木金土';
const HOUR = 3600000;
const REMINDERS = [
  [0, '時間通り'], [5, '5分前'], [10, '10分前'], [15, '15分前'], [20, '20分前'], [25, '25分前'], [30, '30分前'],
  [45, '45分前'], [60, '1時間前'], [120, '2時間前'], [180, '3時間前'], [720, '12時間前'], [1440, '24時間前'],
  [2880, '2日前'], [10080, '1週間前'],
];
const ZONES = [
  'Asia/Tokyo', 'Asia/Seoul', 'Asia/Shanghai', 'Asia/Taipei', 'Asia/Bangkok', 'Asia/Singapore', 'Asia/Kolkata',
  'Asia/Dubai', 'Europe/London', 'Europe/Paris', 'America/New_York', 'America/Chicago', 'America/Denver',
  'America/Los_Angeles', 'Pacific/Honolulu', 'Australia/Sydney', 'UTC',
];
const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 日付と時刻を、ずれの計算用の数値にする */
const toStamp = (date, time) => Date.parse(`${date}T${time || '00:00'}:00Z`);
const fromStamp = (ms) => {
  const iso = new Date(ms).toISOString();
  return [iso.slice(0, 10), iso.slice(11, 16)];
};

function zoneLabel(timeZone) {
  const part = (timeZoneName) => new Intl.DateTimeFormat('ja-JP', { timeZone, timeZoneName })
    .formatToParts(new Date()).find((p) => p.type === 'timeZoneName').value;
  return `${part('long')}（${timeZone.split('/').pop().replace('_', ' ')}） ${part('shortOffset')}`;
}

function repeatOptions() {
  const date = new Date(toStamp($('#calDate').value));
  const [m, d] = [date.getUTCMonth() + 1, date.getUTCDate()];
  return [
    ['', '繰り返さない'], ['daily', '毎日'], ['weekdays', '平日（月〜金）'], ['tuethu', '毎週火、木'],
    ['weekly', `毎週${WEEKDAYS[date.getUTCDay()]}曜日`], ['monthly', `毎月${d}日`], ['yearly', `毎年${m}月${d}日`],
  ];
}

/** 日付の表示・繰り返し・通知を、今の入力に合わせる */
function showCalendarForm() {
  for (const id of ['#calDate', '#calEndDate']) {
    const [y, m, d] = $(id).value.split('-').map(Number);
    $(`${id}Text`).textContent = `${y}年${m}月${d}日(${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
  }
  const allDay = $('#calAllDay').checked;
  $('#calTime').hidden = $('#calEnd').hidden = allDay;
  $('#calZone').textContent = zoneLabel(calExtra.timeZone);
  $('#calRepeat').textContent = repeatOptions().find(([key]) => key === calExtra.repeat)[1];
  const list = calExtra.reminders;
  const note = el('p', { className: 'note', textContent: list ? '通知しない' : 'カレンダーの設定のまま' });
  $('#calReminders').replaceChildren(...(list?.length ? list.map((minutes, at) => el('div', { className: 'reminder' },
    el('button', { type: 'button', className: 'choice', textContent: REMINDERS.find(([v]) => v === minutes)?.[1] ?? `${minutes}分前`,
      onclick: () => pick(REMINDERS, minutes, (v) => { list[at] = v; }) }),
    el('button', { type: 'button', className: 'remove', textContent: '−', ariaLabel: 'この通知を削除',
      onclick: () => { list.splice(at, 1); showCalendarForm(); } }),
  )) : [note]));
  $('#calAddReminder').hidden = (list?.length ?? 0) >= 5; // カレンダーの上限
}

/** 一覧から1つ選ぶ画面 */
function pick(options, current, done) {
  const buttons = options.map(([value, label]) => {
    const button = el('button', { type: 'button', textContent: label, role: 'radio', ariaChecked: String(value === current) });
    button.onclick = () => {
      $('#pickDialog').close();
      done(value);
      showCalendarForm();
    };
    return button;
  });
  $('#pickList').replaceChildren(...buttons);
  $('#pickDialog').showModal();
  buttons[options.findIndex(([value]) => value === current)]?.focus();
}

function openCalendar(id) {
  const item = state.items[id];
  const saved = item.calendar;
  calId = id;
  const [title, ...rest] = item.text.split('\n');
  $('#calTitle').value = title;
  $('#calBody').value = rest.join('\n');
  $('#calRemoved').hidden = !saved?.removed;
  $('#calLink').hidden = saved?.removed || !saved?.link?.startsWith('https://');
  if (!$('#calLink').hidden) $('#calLink a').href = saved.link;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const date = saved?.date || today;
  const time = saved?.time || '';
  let endDate = saved?.endDate || date;
  let endTime = saved?.endTime || '';
  if (time && !endTime) [endDate, endTime] = fromStamp(toStamp(date, time) + HOUR);
  $('#calDate').value = date;
  $('#calTime').value = time;
  $('#calEndDate').value = endDate;
  $('#calEnd').value = endTime;
  $('#calAllDay').checked = !time;
  $('#calImportant').checked = !!saved?.important;
  $('#calDone').checked = !!saved?.done;
  $('#calLocation').value = saved?.location || '';
  calExtra = {
    timeZone: saved?.timeZone || deviceZone(),
    repeat: saved?.repeat || '',
    // 新しい予定は10分前。前の版で登録した予定は、指定するまで触らない
    reminders: saved ? saved.reminders?.slice() ?? null : [10],
  };
  calStart = toStamp(date, time);
  $('#calError').textContent = '';
  $('#calSave').textContent = !saved ? '登録' : saved.removed ? 'もう一度登録' : '変更を保存';
  showCalendarForm();
  $('#calDialog').showModal();
  document.activeElement.blur(); // 開いた直後にキーボードを出さない
  $('#calScroll').scrollTop = 0;
}

/** 開始を変えたら、長さを保ったまま終了もずらす */
function startChanged() {
  const start = toStamp($('#calDate').value, $('#calTime').value);
  let end = toStamp($('#calEndDate').value, $('#calEnd').value) + (start - calStart);
  if ($('#calTime').value && end <= start) end = start + HOUR;
  const [endDate, endTime] = fromStamp(end);
  $('#calEndDate').value = endDate;
  if ($('#calEnd').value) $('#calEnd').value = endTime;
  calStart = start;
  showCalendarForm();
}

$('#calDate').addEventListener('change', (e) => {
  if (!e.target.value) e.target.value = fromStamp(calStart)[0];
  startChanged();
});
$('#calTime').addEventListener('change', startChanged);
$('#calEndDate').addEventListener('change', (e) => {
  if (!e.target.value) e.target.value = $('#calDate').value;
  showCalendarForm();
});
for (const input of [$('#calDate'), $('#calEndDate')]) {
  input.addEventListener('click', () => input.showPicker?.());
}

// 終日を外して時刻が空なら、次の正時からの1時間を入れておく
$('#calAllDay').addEventListener('change', (e) => {
  if (!e.target.checked && !$('#calTime').value) {
    const date = $('#calDate').value;
    const time = `${String((new Date().getHours() + 1) % 24).padStart(2, '0')}:00`;
    $('#calTime').value = time;
    let [endDate, endTime] = fromStamp(toStamp(date, time) + HOUR);
    if ($('#calEndDate').value > date) endDate = $('#calEndDate').value;
    $('#calEndDate').value = endDate;
    $('#calEnd').value = endTime;
    calStart = toStamp(date, time);
  }
  showCalendarForm();
});

$('#calZone').addEventListener('click', () => {
  const zones = [...new Set([deviceZone(), calExtra.timeZone, ...ZONES])];
  pick(zones.map((z) => [z, zoneLabel(z)]), calExtra.timeZone, (v) => { calExtra.timeZone = v; });
});
$('#calRepeat').addEventListener('click', () => pick(repeatOptions(), calExtra.repeat, (v) => { calExtra.repeat = v; }));
$('#calAddReminder').addEventListener('click', () => pick(REMINDERS, null, (v) => {
  calExtra.reminders = [...new Set([...(calExtra.reminders ?? []), v])];
}));
$('#pickDialog').addEventListener('click', (e) => {
  if (e.target === $('#pickDialog')) $('#pickDialog').close(); // 外側を押したら閉じる
});
$('#calForm').addEventListener('submit', (e) => e.preventDefault());

// ---- 時間設定（数字キーで入力） ----
let timeTarget = null;
let timeDigits = [0, 0, 0, 0];
let timePos = 0;

function showTime() {
  for (const box of document.querySelectorAll('#timeDigits button')) {
    const at = Number(box.dataset.pos);
    box.textContent = timeDigits[at];
    box.classList.toggle('current', at === timePos);
  }
}

function openTime(input) {
  timeTarget = input;
  timeDigits = [...(input.value || '00:00').replace(':', '')].map(Number);
  timePos = 0;
  showTime();
  $('#timeDialog').showModal();
  document.activeElement.blur(); // 最初のキーに枠が付かないようにする
}

function typeDigit(d) {
  if (timePos === 0 && d > 2) {
    timeDigits.splice(0, 2, 0, d); // 「9」だけで 09 時にする
    timePos = 2;
  } else if (timePos === 2 && d > 5) {
    timeDigits.splice(2, 2, 0, d);
    timePos = 3;
  } else {
    if (timePos === 1 && timeDigits[0] === 2 && d > 3) return; // 24時以降は入れない
    timeDigits[timePos] = d;
    if (timePos === 0 && d === 2 && timeDigits[1] > 3) timeDigits[1] = 0;
    timePos = Math.min(3, timePos + 1);
  }
  showTime();
}

function timeKey(key) {
  if (key === 'back') {
    timePos = Math.max(0, timePos - 1);
    timeDigits[timePos] = 0;
    showTime();
  } else if (key === 'now') {
    const now = new Date();
    timeDigits = [...`${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`].map(Number);
    timePos = 0;
    showTime();
  } else {
    typeDigit(Number(key));
  }
}

function setTime() {
  const [a, b, c, d] = timeDigits;
  timeTarget.value = `${a}${b}:${c}${d}`;
  timeTarget.dispatchEvent(new Event('change'));
  $('#timeDialog').close();
}

for (const id of ['#calTime', '#calEnd']) {
  $(id).addEventListener('click', () => openTime($(id)));
  $(id).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openTime($(id));
  });
}
$('#timeDialog').addEventListener('click', (e) => {
  const { key, pos } = e.target.dataset;
  if (key) timeKey(key);
  else if (pos) {
    timePos = Number(pos);
    showTime();
  }
});
$('#timeDialog').addEventListener('keydown', (e) => {
  if (/^[0-9]$/.test(e.key)) typeDigit(Number(e.key));
  else if (e.key === 'Backspace') timeKey('back');
  else if (e.key === 'Enter') setTime();
  else return;
  e.preventDefault();
});
$('#timeSet').addEventListener('click', setTime);
$('#timeClear').addEventListener('click', () => {
  timeDigits = [0, 0, 0, 0];
  timePos = 0;
  showTime();
});

$('#calSave').addEventListener('click', async () => {
  const id = calId;
  const date = $('#calDate').value;
  const endDate = $('#calEndDate').value;
  const allDay = $('#calAllDay').checked;
  const time = allDay ? '' : $('#calTime').value;
  const endTime = allDay ? '' : $('#calEnd').value;
  const title = $('#calTitle').value.trim();
  const body = $('#calBody').value.trimEnd();
  const text = !title ? body.trim() : body ? `${title}\n${body}` : title;
  const problem = !text ? 'タイトルを入れてください'
    : !allDay && !(time && endTime) ? '開始と終了の時刻を入れてください'
      : (allDay ? endDate < date : toStamp(endDate, endTime) <= toStamp(date, time)) ? '終了は開始より後にしてください' : '';
  if (problem) {
    $('#calError').textContent = problem;
    return;
  }
  const input = {
    text, date, time, endDate, endTime, important: $('#calImportant').checked, done: $('#calDone').checked,
    location: $('#calLocation').value.trim(), ...calExtra,
  };
  $('#calSave').disabled = true;
  $('#calError').textContent = '';
  try {
    const owner = account?.id;
    if (!G.hasScope(G.CALENDAR_SCOPE, owner)) await connect([G.DRIVE_SCOPE, G.CALENDAR_SCOPE]);
    if ((owner && account.id !== owner) || !state.items[id]) {
      $('#calDialog').close();
      toast('アカウントが変わったため、カレンダーには登録していません');
      return;
    }
    const { calendar, updated } = await G.saveEvent(input, account.id, state.items[id].calendar);
    M.setText(state, id, text);
    M.setCalendar(state, id, calendar);
    changed();
    $('#calDialog').close();
    toast(updated ? 'カレンダーの予定を変更しました' : 'カレンダーに登録しました', '開く', () => open(calendar.link, '_blank', 'noopener'));
  } catch (err) {
    $('#calError').textContent = err.message;
  } finally {
    $('#calSave').disabled = false;
  }
});

// アプリで削除した予定を、カレンダーからも消す。
// ログインが切れていたり通信できないときは残しておき、次の同期のあとに消す
const UNDO_WAIT = 7000;
let calDeleting = false;

async function deleteCalendarEvents() {
  const owner = account?.id;
  if (calDeleting || !loggedIn() || !navigator.onLine || !G.hasScope(G.CALENDAR_SCOPE, owner)) return;
  calDeleting = true;
  let done = false;
  try {
    const targets = Object.values(state.items).filter((i) => i.deleted && i.calendar?.deleteRequested
      && !i.calendar.removed && Date.now() - i.delAt >= UNDO_WAIT - 100);
    for (const { id, calendar } of targets) {
      if (!await G.deleteEvent(calendar.eventId, owner)) continue;
      if (account?.id !== owner) return;
      const item = state.items[id];
      if (item?.calendar?.eventId !== calendar.eventId) continue;
      M.setCalendar(state, id, { ...item.calendar, removed: true, deleteRequested: false });
      done = true;
    }
  } catch {
    // 次の機会に消す
  } finally {
    calDeleting = false;
    if (done && account?.id === owner) changed();
  }
}

// カレンダー側で削除された予定を調べて、印に反映する
let calChecked = 0;
let calChecking = false;

async function checkCalendar(force = false) {
  const owner = account?.id;
  if (calChecking || !loggedIn() || !navigator.onLine || !G.hasScope(G.CALENDAR_SCOPE, owner)) return;
  if (!force && Date.now() - calChecked < 60000) return;
  calChecking = true;
  calChecked = Date.now();
  let found = false;
  try {
    const targets = Object.values(state.items).filter((i) => !i.deleted && i.calendar?.eventId);
    for (const { id, calendar } of targets) {
      const removed = await G.eventRemoved(calendar.eventId, owner);
      if (account?.id !== owner) return;
      const now = state.items[id]?.calendar;
      // 調べている間に登録し直されていたら、古い結果は使わない
      if (removed === null || now?.eventId !== calendar.eventId || !!now.removed === removed) continue;
      M.setCalendar(state, id, { ...now, removed });
      found = true;
    }
  } catch {
    // 通信できないときは次の機会に調べる
  } finally {
    calChecking = false;
    if (found && account?.id === owner) changed();
  }
}

// ---- ログインと同期 ----
const drive = new Drive(() => G.getToken(account?.id));
const loggedIn = () => !signedOut && !!G.getToken(account.id);
let syncing = null;
let syncTimer;
let syncError = '';

function status() {
  const btn = $('#syncBtn');
  if (signedOut) btn.textContent = 'ログインして同期';
  else if (!loggedIn()) btn.textContent = meta.dirty ? '⚠ 未同期・タップで再接続' : '⚠ タップで再接続';
  else if (syncing) btn.textContent = '同期中…';
  else if (syncError) btn.textContent = '⚠ 同期できません';
  else btn.textContent = meta.dirty ? '未同期' : '✓ 同期済み';
  btn.title = account?.email || '';
}

/**
 * ボタン操作の直後に呼ぶ。許可を取り、アカウントに合った保存先に切り替える。
 * ログアウト後は account がないので、必ずアカウントを選ぶ画面が出る。
 */
async function connect(scopes) {
  const token = await G.signIn(scopes, account?.email);
  const user = await new Drive(() => token.token).user();
  const next = { id: user.permissionId, email: user.emailAddress };
  if (account?.id !== next.id) {
    finishEdit();
    // ログイン前に書いたメモは、確認してから引き継ぐ（間違えたアカウントに混ざらないように）
    const count = account ? 0 : M.liveCount(state);
    const carried = count && confirm(`この端末にあるメモ ${count} 件を、${next.email} に追加しますか？\n「キャンセル」なら追加せず、ログアウト中のメモとして端末に残します。`)
      ? state : null;
    G.saveToken(token, next.id);
    account = next;
    selected = null;
    syncError = '';
    load();
    if (carried) {
      state = M.merge(state, carried);
      meta.dirty = true;
      localStorage.removeItem('memo.data.local');
    }
    store();
  } else {
    G.saveToken(token, next.id);
    account = next;
  }
  localStorage.setItem('memo.account', JSON.stringify(account));
  signedOut = false;
  render();
  scheduleSync(0);
}

function scheduleSync(delay) {
  clearTimeout(syncTimer);
  status();
  syncTimer = setTimeout(sync, delay);
}

function sync() {
  if (syncing) return syncing;
  if (!loggedIn() || !navigator.onLine) {
    status();
    return Promise.resolve();
  }
  const owner = account.id;
  // 通信中にアカウントを切り替えても、別のアカウントのドライブには書かない
  const remote = new Drive(() => G.getToken(owner));
  syncing = (async () => {
    const before = changes;
    const result = await remote.sync(state, { known: meta.version, dirty: meta.dirty });
    if (account?.id !== owner || signedOut) return;
    const merged = M.merge(result.state, state); // 通信中の操作も残す
    const different = !M.sameState(merged, state);
    state = merged;
    meta.version = result.version;
    meta.dirty = changes !== before;
    syncError = '';
    store();
    if (different) render();
    if (M.liveCount(state) && Date.now() - meta.lastBackup > DAY) {
      const snapshot = state;
      const last = (await remote.backups()).find((b) => b.auto);
      if (!last || Date.now() - Date.parse(last.time) > DAY) await remote.backup(snapshot, { auto: true });
      if (account?.id !== owner) return;
      meta.lastBackup = Date.now();
      store();
    }
  })().then(() => { deleteCalendarEvents(); checkCalendar(); }).catch((err) => {
    if (account?.id !== owner) return;
    if (err instanceof AuthError) G.forgetToken();
    else syncError = err.message;
  }).finally(() => {
    syncing = null;
    status();
    if (account?.id !== owner) scheduleSync(0);
    else if (meta.dirty && !syncError) scheduleSync(2000);
  });
  status();
  return syncing;
}

$('#syncBtn').addEventListener('click', async () => {
  try {
    if (!loggedIn()) await connect([G.DRIVE_SCOPE]);
    else {
      meta.version = '';
      await sync();
      await checkCalendar(true);
      if (syncError) toast(syncError);
    }
  } catch (err) {
    toast(err.message);
  }
});

addEventListener('online', () => scheduleSync(0));
document.addEventListener('visibilitychange', () => scheduleSync(0));
setInterval(() => { if (!document.hidden) sync(); }, 30000);
// 別のタブで変更されたら取り込む
addEventListener('storage', (e) => {
  if (e.key === 'memo.account') return location.reload();
  if (e.key !== keyFor('data') || !e.newValue) return;
  state = M.merge(state, M.parseState(JSON.parse(e.newValue)));
  render();
});

// ---- メニュー ----
$('#menuBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#menuAccount').textContent = signedOut ? 'ログインしていません' : account.email;
  $('#menu [data-menu=logout]').hidden = signedOut;
  $('#menu').hidden = !$('#menu').hidden;
});
document.addEventListener('click', () => { $('#menu').hidden = true; });
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

async function restore(backup, message) {
  state = M.restoreFrom(state, backup);
  selected = null;
  changed();
  toast(message);
}

async function needLogin() {
  if (!loggedIn()) await connect([G.DRIVE_SCOPE]);
}

const menu = {
  settings() {
    showSettings();
    $('#settingsDialog').showModal();
  },
  async backup() {
    await needLogin();
    await drive.backup(state);
    toast('Google ドライブにバックアップしました');
  },
  async restore() {
    await needLogin();
    const backups = await drive.backups();
    const nodes = backups.map((b) => {
      const button = el('button', {
        type: 'button',
        textContent: `${new Date(b.time).toLocaleString('ja-JP')}　${b.count}件${b.auto ? '（自動）' : ''}`,
      });
      button.onclick = async () => {
        if (!confirm(`${button.textContent}\nの内容に戻しますか？`)) return;
        try {
          const data = await drive.read(b.id);
          await drive.backup(state);
          await restore(data, '復元しました');
          $('#restoreDialog').close();
        } catch (err) {
          toast(err.message);
        }
      };
      return el('li', {}, button);
    });
    $('#backupList').replaceChildren(...(nodes.length ? nodes : [el('li', { textContent: 'バックアップはまだありません' })]));
    $('#restoreDialog').showModal();
  },
  export() {
    const url = URL.createObjectURL(new Blob([M.toText(state)], { type: 'text/plain;charset=utf-8' }));
    el('a', { href: url, download: `memo-${new Date().toLocaleDateString('sv-SE')}.txt` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  import() {
    $('#importFile').click();
  },
  logout() {
    if (signedOut) return;
    const warn = meta.dirty ? '\n※まだ同期していない変更は、次に同じアカウントでログインするまでドライブに送られません。' : '';
    if (!confirm(`ログアウトしますか？${warn}`)) return;
    const wipe = confirm('この端末に保存したメモも消しますか？\n（共有の端末では「OK」。ドライブの内容は残ります）');
    if (wipe) ['data', 'meta', 'collapsed'].forEach((n) => localStorage.removeItem(keyFor(n)));
    G.forgetToken();
    localStorage.removeItem('memo.account');
    account = null;
    signedOut = true;
    selected = null;
    editing = null;
    load();
    render();
    status();
  },
};

$('#menu').addEventListener('click', async (e) => {
  const name = e.target.dataset.menu;
  if (!name) return;
  finishEdit();
  try {
    await menu[name]();
  } catch (err) {
    toast(err.message);
  }
});

$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const content = await file.text();
    // 以前の形式（json）で書き出したファイルも読める
    const data = /\.json$/i.test(file.name) ? M.parseState(JSON.parse(content)) : M.fromText(content, state);
    if (!confirm(`ファイルの内容（${M.liveCount(data)}件）に置き換えますか？\n今の内容は先に書き出しておくと安全です。`)) return;
    await restore(data, 'ファイルから復元しました');
  } catch (err) {
    toast(err instanceof SyntaxError ? 'ファイルを読み取れません' : err.message);
  }
});

// ---- 表示の設定（端末ごと） ----
const COLORS = ['bg', 'card', 'text', 'accent'];
let settings = readJson('memo.settings') || {};

function applySettings() {
  const root = document.documentElement.style;
  root.setProperty('--font', `${settings.font || 16}px`);
  root.setProperty('--tool', settings.tool || 1);
  for (const name of COLORS) {
    if (settings[name]) root.setProperty(`--${name}`, settings[name]);
    else root.removeProperty(`--${name}`);
  }
  // 色を変えたときは、選択中の色や線の色もそれに合わせる
  const custom = COLORS.some((n) => settings[n]);
  if (custom) keepReadable(root);
  const mixes = {
    sel: 'color-mix(in srgb, var(--accent) 20%, var(--card))',
    line: 'color-mix(in srgb, var(--text) 16%, var(--card))',
    sub: 'color-mix(in srgb, var(--text) 62%, var(--card))',
  };
  for (const [name, value] of Object.entries(mixes)) {
    if (custom) root.setProperty(`--${name}`, value);
    else root.removeProperty(`--${name}`);
  }
}

/** 文字やボタンが背景に埋もれる配色は、読める色に置き換えて表示する（設定の値は変えない） */
function keepReadable(root) {
  const style = getComputedStyle(document.documentElement);
  const [bg, card, text, accent] = COLORS.map((n) => style.getPropertyValue(`--${n}`).trim());
  const worst = (c) => Math.min(contrast(c, bg), contrast(c, card));
  const readable = worst('#000000') > worst('#ffffff') ? '#000000' : '#ffffff';
  if (worst(text) < 2) root.setProperty('--text', readable);
  if (contrast(accent, bg) < 1.5) root.setProperty('--accent', readable);
}

/** #rrggbb どうしの明るさの差（1〜21） */
function contrast(a, b) {
  const lum = (hex) => [1, 3, 5].reduce((sum, at, n) => {
    const v = parseInt(hex.slice(at, at + 2), 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][n] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function showSettings() {
  $('#setFont').value = settings.font || 16;
  $('#setTool').value = settings.tool || 1;
  const style = getComputedStyle(document.documentElement);
  for (const name of COLORS) $(`#set-${name}`).value = settings[name] || style.getPropertyValue(`--${name}`).trim();
}

$('#settingsDialog').addEventListener('input', (e) => {
  const { name, value } = e.target;
  settings[name] = name === 'font' || name === 'tool' ? Number(value) : value;
  localStorage.setItem('memo.settings', JSON.stringify(settings));
  applySettings();
});

$('#setReset').addEventListener('click', () => {
  settings = {};
  localStorage.removeItem('memo.settings');
  applySettings();
  showSettings();
});

applySettings();
load();
const pending = localStorage.getItem('memo.pending');
if (state.items[pending]?.text === '' && !M.buildTree(state).has(pending)) {
  M.removeTree(state, pending);
  meta.dirty = true;
  store();
}
localStorage.removeItem('memo.pending');
render();
scheduleSync(0);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
