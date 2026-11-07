'use strict';

const DEFAULTS = [
  { time: '08:30', enabled: true,  templateId: 'post' },
  { time: '11:00', enabled: true,  templateId: 'post' },
  { time: '16:00', enabled: true,  templateId: 'post' },
  { time: '19:00', enabled: true,  templateId: 'post' },
  { time: '22:30', enabled: true,  templateId: 'post' },
];

// `title` / `body` are the default notification text of editable presets.
const TEMPLATES = {
  post:    { emoji: '📝', name: '发帖提醒', title: '该发帖啦！', body: '记得今天的 Facebook 内容更新哦~' },
  checkin: { emoji: '✅', name: '每日打卡' },
  custom:  { emoji: '🖊️', name: '自定义' },
};

const $ = (id) => document.getElementById(id);
const pad2 = (n) => String(n).padStart(2, '0');

// 与 background.js 相同的校验：存储里的数据可能被损坏或篡改，
// 只接受形状正确的提醒，时间非法、模板未知的一律丢弃或修正。
const TEMPLATE_IDS = ['post', 'checkin', 'custom'];
const MAX_REMINDERS = 1440;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 1000;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function isValidTime(s) {
  return typeof s === 'string' && TIME_RE.test(s);
}
function normalizeReminders(raw) {
  if (!Array.isArray(raw)) return DEFAULTS.slice();
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (!isValidTime(r.time)) continue;
    if (seen.has(r.time)) continue;
    seen.add(r.time);
    const item = {
      time: r.time,
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
      templateId: TEMPLATE_IDS.includes(r.templateId) ? r.templateId : 'post',
    };
    if (typeof r.customTitle === 'string' && r.customTitle) {
      item.customTitle = r.customTitle.slice(0, MAX_TITLE_CHARS);
    }
    if (typeof r.customBody === 'string' && r.customBody) {
      item.customBody = r.customBody.slice(0, MAX_BODY_CHARS);
    }
    out.push(item);
    if (out.length >= MAX_REMINDERS) break;
  }
  if (!out.length) return DEFAULTS.slice();
  out.sort((a, b) => a.time.localeCompare(b.time));
  return out;
}

function period(t) {
  const h = parseInt((t || '0').split(':')[0], 10);
  if (h < 6)  return { label: '凌晨', cls: 'b-lc' };
  if (h < 9)  return { label: '早上', cls: 'b-zs' };
  if (h < 12) return { label: '上午', cls: 'b-sw' };
  if (h < 14) return { label: '中午', cls: 'b-zw' };
  if (h < 18) return { label: '下午', cls: 'b-xw' };
  if (h < 20) return { label: '傍晚', cls: 'b-bw' };
  if (h < 23) return { label: '晚上', cls: 'b-ws' };
  return { label: '深夜', cls: 'b-sy' };
}

let reminders = [];

// ── Load & Main Render ────────────────────────────────────────
function setReminders(list) {
  reminders = normalizeReminders(list);
  renderMain();
}

function load() {
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  chrome.storage.local.get('reminders', (d) => {
    if (chrome.runtime.lastError) { setReminders(DEFAULTS); return; }
    if (d.reminders !== undefined) { setReminders(d.reminders); return; }
    // First run after upgrade: fall back to the old synced copy
    chrome.storage.sync.get('reminders', (s) => {
      if (chrome.runtime.lastError) { setReminders(DEFAULTS); return; }
      setReminders(s.reminders || DEFAULTS);
    });
  });
  // 打开弹窗时静默检查更新：无新版不弹任何提示，有新版只让药丸变橙并弹更新窗口。
  checkForUpdates({ force: false, showDialog: true, showLatestToast: false });
  // 打开弹窗时顺便做一次自检并刷新底部状态行（后台会补建丢了的闹钟、补发错过的提醒）。
  refreshStatus();
}

function activeText() {
  return `今日 ${reminders.filter(r => r.enabled).length} 个时间点已激活`;
}

function renderMain() {
  const list = $('time-list');
  $('act-txt').textContent = activeText();

  list.innerHTML = '';
  reminders.forEach((r, i) => {
    const p   = period(r.time);
    const tpl = TEMPLATES[r.templateId] || TEMPLATES.post;

    // Pill text: custom title, or a per-time override of the post preset
    let pillName = tpl.name;
    let tip = '点击更换模板或修改内容';
    if (r.templateId === 'custom' && r.customTitle) {
      pillName = r.customTitle;
      tip = r.customBody ? `${r.customTitle}\n${r.customBody}` : r.customTitle;
    } else if (r.templateId === 'post' && (r.customTitle !== undefined || r.customBody !== undefined)) {
      const t = r.customTitle !== undefined ? r.customTitle : tpl.title;
      const b = r.customBody  !== undefined ? r.customBody  : tpl.body;
      pillName = t;
      tip = `${t}\n${b}`;
    }

    const row = document.createElement('div');
    row.className = 'time-row' + (r.enabled ? '' : ' off');
    row.innerHTML = `
      <span class="badge ${p.cls}">${p.label}</span>
      <span class="time-val" title="点击修改时间"></span>
      <button class="tpl-pill" title="点击更换模板">
        <span class="tpl-pill-emoji">${tpl.emoji}</span>
        <span class="tpl-pill-name"></span>
        <span class="tpl-pill-arrow">▼</span>
      </button>
      <label class="tog">
        <input type="checkbox" ${r.enabled ? 'checked' : ''}>
        <span class="tog-track"></span>
      </label>
      <button class="row-del" title="删除此时间点">✕</button>`;

    row.querySelector('.tpl-pill-name').textContent = pillName;
    row.querySelector('.tpl-pill').title = tip;
    row.querySelector('.time-val').textContent = r.time;

    // Click the time to edit it in place
    row.querySelector('.time-val').addEventListener('click', (e) => startTimeEdit(i, e.currentTarget));

    // Toggle
    const cb = row.querySelector('input');
    cb.addEventListener('change', () => {
      reminders[i].enabled = cb.checked;
      row.classList.toggle('off', !cb.checked);
      $('act-txt').textContent = activeText();
      persistAndResetAlarms();
    });

    // Template pill → open template picker
    row.querySelector('.tpl-pill').addEventListener('click', () => openTemplatePicker(i));

    // Delete this time point
    row.querySelector('.row-del').addEventListener('click', () => {
      if (reminders.length <= 1) { showToast('至少保留一个提醒时间'); return; }
      reminders.splice(i, 1);
      renderMain();
      persistAndResetAlarms();
    });

    list.appendChild(row);
  });
}

function persistAndResetAlarms(cb) {
  chrome.storage.local.set({ reminders }, () => {
    if (chrome.runtime.lastError) { showToast('保存失败，请重试'); return; }
    chrome.runtime.sendMessage({ type: 'RESET_ALARMS' }, () => { /* 弹窗关闭时可能无回复，忽略 */ });
    refreshStatus();
    if (cb) cb();
  });
}

// ── 通用后台请求（20 秒超时兜底） ─────────────────────────────
function requestBackground(type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('后台无响应，请稍后再试')), 20000);
    try {
      chrome.runtime.sendMessage({ type }, (res) => {
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) { reject(new Error(err.message || '无法联系后台')); return; }
        if (!res || !res.ok) { reject(new Error((res && res.error) || '操作失败')); return; }
        resolve(res);
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

// ── 底部状态行（诊断） ────────────────────────────────────────
async function refreshStatus() {
  try {
    const res = await requestBackground('GET_STATUS');
    const s = res.status;
    const nextEl = $('status-next');
    const healthEl = $('status-health');
    if (!nextEl || !healthEl) return;
    if (s.next) {
      const label = s.next.today ? '今天' : '明天';
      nextEl.textContent = `下次提醒 ${label} ${s.next.time}`;
    } else {
      nextEl.textContent = '下次提醒 —';
    }
    const lastText = s.last ? (s.last.time === 'test' ? '测试通知' : s.last.time) : null;
    const lastPart = lastText ? ` · 上次 ${lastText}` : '';
    if (!s.alarmsOk) {
      healthEl.textContent = '● 闹钟异常，正在恢复' + lastPart;
      healthEl.className = 'bad';
    } else if (s.permission === 'denied') {
      healthEl.textContent = '● 通知权限已关闭' + lastPart;
      healthEl.className = 'bad';
    } else {
      healthEl.textContent = '● 闹钟正常' + lastPart;
      healthEl.className = 'ok';
    }
  } catch (_) {
    const healthEl = $('status-health');
    if (healthEl) { healthEl.textContent = '● 状态获取失败'; healthEl.className = 'bad'; }
  }
}

// ── 备份与恢复 ────────────────────────────────────────────────
// 备份文件：JSON，包含全部提醒（时间、开关、模板、标题正文）。
// 导入时严格校验：不合格式的文件直接拒绝，不动现有数据。
const BACKUP_APP = 'reminder-assistant';
const MAX_BACKUP_BYTES = 1000000; // 1MB：1440 条提醒也远不到这个数

function buildBackup() {
  return {
    app: BACKUP_APP,
    version: currentVersion(),
    exportedAt: new Date().toISOString(),
    reminders: reminders.map((r) => {
      const item = { time: r.time, enabled: r.enabled, templateId: r.templateId };
      if (r.customTitle !== undefined) item.customTitle = r.customTitle;
      if (r.customBody !== undefined) item.customBody = r.customBody;
      return item;
    }),
  };
}

function backupFileName() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  return `reminder-assistant-backup-${ymd}.json`;
}

// 严格校验备份内容：不经过 normalizeReminders 的默认回退，
// 空的、坏的备份一律拒绝，不会把默认提醒当成导入结果。
function validateBackup(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.app !== undefined && data.app !== BACKUP_APP) return null;
  if (data.version !== undefined && (typeof data.version !== 'string' || !parseVersionTag(data.version))) return null;
  if (!Array.isArray(data.reminders) || !data.reminders.length || data.reminders.length > MAX_REMINDERS) return null;
  const seen = new Set();
  const out = [];
  for (const r of data.reminders) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    if (!isValidTime(r.time)) return null;
    if (seen.has(r.time)) return null;
    seen.add(r.time);
    const item = {
      time: r.time,
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
      templateId: TEMPLATE_IDS.includes(r.templateId) ? r.templateId : 'post',
    };
    if (typeof r.customTitle === 'string' && r.customTitle) {
      item.customTitle = r.customTitle.slice(0, MAX_TITLE_CHARS);
    }
    if (typeof r.customBody === 'string' && r.customBody) {
      item.customBody = r.customBody.slice(0, MAX_BODY_CHARS);
    }
    out.push(item);
  }
  out.sort((a, b) => a.time.localeCompare(b.time));
  return out;
}

function exportBackup() {
  try {
    const text = JSON.stringify(buildBackup(), null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const name = backupFileName();
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    $('bk-exported-name').textContent = name;
    $('bk-exported').classList.remove('hidden');
    $('bk-import-confirm').classList.add('hidden');
  } catch (_) {
    showToast('导出失败，请重试');
  }
}

let pendingImport = null; // { name, count, reminders }

function openBackupDialog() {
  $('bk-count').textContent = String(reminders.length);
  $('bk-import-confirm').classList.add('hidden');
  $('bk-exported').classList.add('hidden');
  pendingImport = null;
  $('bk-overlay').classList.remove('hidden');
}

function closeBackupDialog() {
  document.removeEventListener('keydown', onBackupKey);
  $('bk-overlay').classList.add('hidden');
  pendingImport = null;
}

function onBackupKey(e) {
  if (e.key === 'Escape') { e.stopPropagation(); closeBackupDialog(); }
}

$('btn-backup').addEventListener('click', () => {
  document.addEventListener('keydown', onBackupKey);
  openBackupDialog();
});
$('bk-close').addEventListener('click', closeBackupDialog);
$('bk-overlay').addEventListener('mousedown', (e) => { if (e.target === $('bk-overlay')) closeBackupDialog(); });
$('bk-export').addEventListener('click', exportBackup);
$('bk-import').addEventListener('click', () => {
  const input = $('bk-file-input');
  input.value = '';
  input.click();
});
$('bk-file-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    if (file.size > MAX_BACKUP_BYTES) { showToast('备份文件过大，请确认文件是否正确'); return; }
    const text = await file.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { showToast('不是有效的备份文件'); return; }
    const list = validateBackup(data);
    if (!list) { showToast('备份文件内容不正确，未导入'); return; }
    pendingImport = { name: file.name, count: list.length, reminders: list };
    $('bk-file-name').textContent = file.name;
    $('bk-file-count').textContent = String(list.length);
    $('bk-import-confirm').classList.remove('hidden');
    $('bk-exported').classList.add('hidden');
  } catch (_) {
    showToast('读取备份文件失败');
  }
});
$('bk-import-cancel').addEventListener('click', () => {
  pendingImport = null;
  $('bk-import-confirm').classList.add('hidden');
});
$('bk-import-ok').addEventListener('click', () => {
  if (!pendingImport) return;
  const list = pendingImport.reminders;
  const count = pendingImport.count;
  pendingImport = null;
  reminders = normalizeReminders(list);
  persistAndResetAlarms(() => {
    renderMain();
    refreshStatus();
  });
  closeBackupDialog();
  showToast(`已导入 ${count} 个提醒`);
});

// ── 测试通知 ──────────────────────────────────────────────────
let testing = false;
$('btn-test').addEventListener('click', async () => {
  if (testing) return;
  testing = true;
  try {
    const res = await requestBackground('TEST_NOTIFICATION');
    if (res.sample) showToast('测试通知已发送（示例通知）');
    else showToast(`测试通知已发送（${res.time} 的提醒）`);
    refreshStatus();
  } catch (err) {
    if (err && err.message === 'permission_denied') {
      showToast('通知权限已关闭，请在系统设置里打开 Chrome 通知');
    } else {
      showToast(`测试失败：${err.message || err}`);
    }
  } finally {
    testing = false;
  }
});

// ── Inline time edit (main view) ──────────────────────────────
function startTimeEdit(i, span) {
  const inp = document.createElement('input');
  inp.type = 'time';
  inp.className = 'time-edit';
  inp.value = reminders[i].time;
  span.replaceWith(inp);
  inp.focus();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const v = inp.value;
    if (!commit || !v || v === reminders[i].time) { renderMain(); return; }
    if (!isValidTime(v)) { renderMain(); showToast('时间格式不正确'); return; }
    if (reminders.some((r, k) => k !== i && r.time === v)) {
      renderMain();
      showToast(`已有 ${v} 的提醒，请换一个时间`);
      return;
    }
    reminders[i].time = v;
    reminders.sort((a, b) => a.time.localeCompare(b.time));
    renderMain();
    persistAndResetAlarms();
  };
  inp.addEventListener('blur', () => finish(true));
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter')       { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
}

// ── Add a time point ──────────────────────────────────────────
// Starts at 12:00 and walks in 30-minute steps to the first unused time.
function nextFreeTime() {
  const used = new Set(reminders.map(r => r.time));
  const fmt = (m) => `${pad2(Math.floor(m / 60) % 24)}:${pad2(m % 60)}`;
  for (let k = 0; k < 48; k++) {
    const t = fmt(12 * 60 + k * 30);
    if (!used.has(t)) return t;
  }
  for (let m = 0; m < 1440; m++) {
    if (!used.has(fmt(m))) return fmt(m);
  }
  return null;
}

$('btn-add').addEventListener('click', () => {
  const t = nextFreeTime();
  if (!t) { showToast('一天内的每一分钟都已设置提醒'); return; }
  reminders.push({ time: t, enabled: true, templateId: 'post' });
  reminders.sort((a, b) => a.time.localeCompare(b.time));
  renderMain();
  persistAndResetAlarms();
  // Jump straight into editing the new row's time
  const idx  = reminders.findIndex(r => r.time === t);
  const span = document.querySelectorAll('#time-list .time-val')[idx];
  if (span) {
    if (span.scrollIntoView) span.scrollIntoView({ block: 'nearest' });
    startTimeEdit(idx, span);
  }
});

// ── Bulk Buttons ──────────────────────────────────────────────
$('btn-allon').addEventListener('click', () => {
  reminders.forEach(r => (r.enabled = true));
  renderMain();
  persistAndResetAlarms();
});

$('btn-alloff').addEventListener('click', () => {
  reminders.forEach(r => (r.enabled = false));
  renderMain();
  persistAndResetAlarms();
});

// ── View Switching ────────────────────────────────────────────
function showMain() {
  closeEmoji();
  $('mv').classList.remove('hidden');
  $('tv').classList.add('hidden');
}

function showTemplatePicker() {
  $('mv').classList.add('hidden');
  $('tv').classList.remove('hidden');
}

$('btn-back-tv').addEventListener('click', showMain);

// ── Char counter & toast ──────────────────────────────────────
const LIMITS = { title: 34, body: 64 }; // in 字 (see textWidth)
const LABELS = { title: '标题', body: '正文' };
// Width as the system notification renders it: CJK / emoji = 1, ASCII = 0.5
function textWidth(s) {
  let w = 0;
  for (const ch of s.trim()) {
    const cp = ch.codePointAt(0);
    if (cp === 0xFE0F || cp === 0x200D) continue; // emoji modifiers
    w += cp <= 0x7F ? 0.5 : 1;
  }
  return w;
}
const fields = {
  title: { input: $('custom-title'), count: $('title-count'), tip: $('title-tip'), over: false },
  body:  { input: $('custom-body'),  count: $('body-count'),  tip: $('body-tip'),  over: false },
};

let toastTimer;
function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

function updateCounter(key, notify) {
  const f = fields[key], max = LIMITS[key];
  const n = textWidth(f.input.value);
  const over = n > max;
  const extra = Math.ceil(n - max);
  f.count.textContent = `${Math.ceil(n)} / ${max}`;
  f.count.className = 'cnt' + (over ? ' over' : n >= max * 0.8 ? ' warn' : '');
  f.tip.textContent = over ? `超出 ${extra} 字，通知中会显示不全` : '';
  f.input.classList.toggle('over', over);
  if (over && !f.over && notify) showToast(`${LABELS[key]}超出 ${extra} 字，请删减后再保存`);
  f.over = over;
}

Object.keys(fields).forEach((key) => {
  fields[key].input.addEventListener('input', () => updateCounter(key, true));
});

// ── Emoji picker (drawn with the system emoji font) ───────────
const EMOJIS = [
  '📝','✅','⏰','🔔','📢','📣','📌','📅','⭐','🌟',
  '✨','🔥','💡','🎯','🚀','🎉','👍','👏','🙌','🙏',
  '💪','❤️','💙','🕊️','✝️','📖','⛪','🌅','☀️','🌙',
  '🍽️','☕','💬','📷','🎬','📱','💻','⚠️','❗','❓',
  '➡️','✔️','❌','😀','😁','😂','🤣','😊','😍','🥰',
  '😘','😎','🤔','😅','😉','😢','😭','😡','🥳','😇',
  '🙂','😴','🤗','😮','😬','🙄','😌','🤩','😋','👋',
];
const emojiPanel = $('emoji-panel');
let emojiTarget = null; // id of the input the panel inserts into

function closeEmoji() {
  emojiPanel.classList.add('hidden');
  emojiTarget = null;
}

function openEmoji(btn) {
  const id = btn.dataset.target;
  if (!emojiPanel.classList.contains('hidden') && emojiTarget === id) { closeEmoji(); return; }
  emojiTarget = id;
  // Sit directly under the input being edited, so the input stays visible
  const input = $(id);
  emojiPanel.style.top = (input.offsetTop + input.offsetHeight + 3) + 'px';
  emojiPanel.scrollTop = 0;
  emojiPanel.classList.remove('hidden');
}

function insertEmoji(em) {
  const el = $(emojiTarget);
  if (!el) return;
  const s = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
  const e = typeof el.selectionEnd   === 'number' ? el.selectionEnd   : s;
  el.value = el.value.slice(0, s) + em + el.value.slice(e);
  el.setSelectionRange(s + em.length, s + em.length);
  el.dispatchEvent(new Event('input')); // refresh the counter
  el.focus();
}

EMOJIS.forEach((em) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = em;
  b.addEventListener('mousedown', (ev) => ev.preventDefault()); // keep the caret in the input
  b.addEventListener('click', () => insertEmoji(em));
  emojiPanel.appendChild(b);
});
document.querySelectorAll('.emoji-btn').forEach((btn) => {
  btn.addEventListener('click', (ev) => { ev.stopPropagation(); openEmoji(btn); });
});
document.addEventListener('click', (ev) => {
  if (!emojiPanel.classList.contains('hidden') && !emojiPanel.contains(ev.target)) closeEmoji();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !emojiPanel.classList.contains('hidden')) closeEmoji();
});

// ── Template Picker ───────────────────────────────────────────
let pickerIndex = -1; // which reminder we're editing

// Text shown in the title/body fields for an option, or null if that option has no text fields.
// The post preset starts from its default text (or this time point's own override);
// custom starts from this time point's custom text. Nothing is shared between time points.
function fieldValuesFor(r, id) {
  if (id === 'post') {
    const d = TEMPLATES.post;
    const mine = r.templateId === 'post';
    return {
      title: mine && r.customTitle !== undefined ? r.customTitle : d.title,
      body:  mine && r.customBody  !== undefined ? r.customBody  : d.body,
    };
  }
  if (id === 'custom') {
    const mine = r.templateId === 'custom';
    return { title: mine ? (r.customTitle || '') : '', body: mine ? (r.customBody || '') : '' };
  }
  return null;
}

function showFields(id, r) {
  closeEmoji();
  const v = fieldValuesFor(r, id);
  $('custom-fields').classList.toggle('hidden', !v);
  $('btn-reset-default').classList.toggle('hidden', id !== 'post');
  if (!v) return;
  fields.title.input.value = v.title;
  fields.body.input.value  = v.body;
  fields.title.input.placeholder = id === 'post' ? TEMPLATES.post.title : '例：该做任务啦！';
  fields.body.input.placeholder  = id === 'post' ? TEMPLATES.post.body  : '例：别忘了今天的待办事项哦~';
  fields.title.over = false;
  fields.body.over  = false;
  updateCounter('title', false);
  updateCounter('body', false);
}

function markActive(id) {
  document.querySelectorAll('#tv-body .tpl-opt').forEach((opt) => {
    const isActive = opt.dataset.id === id;
    opt.classList.toggle('active', isActive);
    const old = opt.querySelector('.tpl-tick');
    if (old) old.remove();
    if (isActive) {
      const tick = document.createElement('span');
      tick.className = 'tpl-tick';
      tick.textContent = '✓';
      opt.appendChild(tick);
    }
  });
}

function openTemplatePicker(index) {
  pickerIndex = index;
  const r = reminders[index];
  const p = period(r.time);
  $('tv-subtitle').textContent = `${p.label} ${r.time}`;
  const id = r.templateId || 'post';
  markActive(id);
  showFields(id, r);
  showTemplatePicker();
}

// Template option click
document.querySelectorAll('#tv-body .tpl-opt').forEach((opt) => {
  opt.addEventListener('click', () => {
    if (pickerIndex < 0) return;
    markActive(opt.dataset.id);
    showFields(opt.dataset.id, reminders[pickerIndex]);
  });
});

// Restore the post preset's default text in the fields
$('btn-reset-default').addEventListener('click', () => {
  fields.title.input.value = TEMPLATES.post.title;
  fields.body.input.value  = TEMPLATES.post.body;
  updateCounter('title', false);
  updateCounter('body', false);
});

// Save template selection (affects only the time point being edited)
$('btn-tpl-save').addEventListener('click', () => {
  if (pickerIndex < 0) return;

  const activeOpt = document.querySelector('#tv-body .tpl-opt.active');
  if (!activeOpt) return;

  const id = activeOpt.dataset.id;
  const r  = reminders[pickerIndex];

  if (id === 'post' || id === 'custom') {
    let title = fields.title.input.value.trim();
    let body  = fields.body.input.value.trim();
    if (id === 'custom' && !title) { showToast('请填写自定义提醒标题'); return; }
    for (const key of ['title', 'body']) {
      const n = textWidth(fields[key].input.value);
      if (n > LIMITS[key]) {
        showToast(`${LABELS[key]}超出 ${Math.ceil(n - LIMITS[key])} 字，请删减后再保存`);
        fields[key].input.focus();
        return;
      }
    }

    if (id === 'custom') {
      r.templateId  = 'custom';
      r.customTitle = title;
      r.customBody  = body;
    } else {
      // Post preset: empty field falls back to the default; text equal to the default is not stored
      const d = TEMPLATES.post;
      if (!title) title = d.title;
      if (!body)  body  = d.body;
      r.templateId = 'post';
      if (title !== d.title) r.customTitle = title; else delete r.customTitle;
      if (body  !== d.body)  r.customBody  = body;  else delete r.customBody;
    }
  } else {
    r.templateId = id;
    delete r.customTitle;
    delete r.customBody;
  }

  persistAndResetAlarms(() => {
    renderMain();
    showMain();
  });
});

// ── Version pill & update check ─────────────────────────────
// 更新源：GitHub 公开的最新 Release。实际请求由后台 service worker 发起
// 并做缓存、节流与限流退避；这里只比较版本号、画药丸和弹更新窗口。
const UPDATE_REPO_OWNER = 'bstbuku-ship-it';
const UPDATE_REPO_NAME = 'Reminder-Assistant';
const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;
const IGNORED_UPDATE_KEY = 'ra_ignored_update';
const updateState = { release: null, dismissedTag: null, manualChecks: [], ignoredTag: null, checkSeq: 0 };

function parseVersionTag(tag) {
  if (typeof tag !== 'string') return null;
  const m = tag.trim().replace(/^v/i, '').match(/^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
function compareVersions(a, b) {
  const pa = parseVersionTag(a);
  const pb = parseVersionTag(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
function currentVersion() {
  try { return chrome.runtime.getManifest().version; } catch (_) { return '3.1.0'; }
}
function isNewerRelease(release) {
  return !!release && compareVersions(release.tag, `v${currentVersion()}`) > 0;
}

function loadIgnoredTag() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(IGNORED_UPDATE_KEY, (d) => {
        const v = d && d[IGNORED_UPDATE_KEY];
        updateState.ignoredTag = (typeof v === 'string' && parseVersionTag(v)) ? v : null;
        resolve(updateState.ignoredTag);
      });
    } catch (_) { updateState.ignoredTag = null; resolve(null); }
  });
}

function setVersionPill(release) {
  const pill = $('ver');
  if (!pill) return;
  pill.textContent = `v${currentVersion()}`;
  const showUpdate = release && isNewerRelease(release) && release.tag !== updateState.ignoredTag;
  pill.classList.toggle('update-available', !!showUpdate);
  pill.title = showUpdate ? `有新版本 ${release.tag} 可用，点击查看更新` : '点击检查更新';
}

function requestUpdateCheck(force) {
  return new Promise((resolve, reject) => {
    // 20 秒超时兜底：后台请求挂起或 service worker 未唤醒时，不让界面永远等下去。
    const timer = setTimeout(() => reject(new Error('检查更新超时，请稍后再试')), 20000);
    try {
      chrome.runtime.sendMessage({ type: 'checkUpdate', force: !!force }, (res) => {
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) { reject(new Error(err.message || '无法联系后台')); return; }
        if (!res || !res.ok) { reject(new Error((res && res.error) || '检查更新失败')); return; }
        resolve(res.release || null);
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function checkForUpdates({ force = false, showDialog = true, showLatestToast = false } = {}) {
  // 序号：后发起的检查优先，先发起的检查晚到时不再弹气泡/窗口，避免盖掉最新的反馈。
  const mySeq = ++updateState.checkSeq;
  if (force) {
    const now = Date.now();
    updateState.manualChecks = updateState.manualChecks.filter((t) => now - t < 60000);
    if (updateState.manualChecks.length >= 3) {
      showToast('操作频繁，请稍后再试。');
      return null;
    }
    updateState.manualChecks.push(now);
  }
  await loadIgnoredTag();
  try {
    const release = await requestUpdateCheck(force);
    updateState.release = release;
    if (release && isNewerRelease(release)) {
      if (force) {
        updateState.dismissedTag = null; // 手动点药丸：本轮内重新提醒，不受之前关掉的影响
        if (release.tag === updateState.ignoredTag) {
          // 手动点药丸：重新提醒一次，清除本次的“暂时忽略”。
          updateState.ignoredTag = null;
          try { chrome.storage.local.remove(IGNORED_UPDATE_KEY); } catch (_) { /* 忽略 */ }
        }
      }
      setVersionPill(release);
      if (mySeq !== updateState.checkSeq) return release; // 已有更新的检查，不再弹窗口
      if (showDialog && release.tag !== updateState.dismissedTag && $('upd-overlay').classList.contains('hidden')) showUpdateDialog(release);
      return release;
    }
    setVersionPill(release);
    if (mySeq !== updateState.checkSeq) return release;
    if (force && showLatestToast) showToast(`当前已是最新版本（v${currentVersion()}）。`);
    return release;
  } catch (err) {
    if (mySeq !== updateState.checkSeq) return null;
    if (force) showToast(`检查更新失败：${err.message || err}`);
    else console.error(err);
    return null;
  }
}

// 发布页链接只接受本仓库的 releases 地址，其余一律用固定 Releases 首页兜底。
function safeReleaseUrl(raw) {
  try {
    const u = new URL(raw);
    const prefix = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/`.toLowerCase();
    if (u.origin === 'https://github.com' && u.pathname.toLowerCase().startsWith(prefix)) {
      return u.href.slice(0, 2048);
    }
  } catch (_) { /* 不是合法 URL，用兜底 */ }
  return UPDATE_RELEASES_URL;
}

function showUpdateDialog(release) {
  const ov = $('upd-overlay');
  $('upd-cur').textContent = `当前版本 v${currentVersion()}`;
  $('upd-new').textContent = release.tag;
  const nameEl = $('upd-name');
  const notesEl = $('upd-notes');
  if (release.name && release.name !== release.tag) {
    nameEl.textContent = release.name;
    nameEl.classList.remove('hidden');
  } else {
    nameEl.textContent = '';
    nameEl.classList.add('hidden');
  }
  if (release.body) {
    notesEl.textContent = release.body;
    notesEl.classList.remove('hidden');
  } else {
    notesEl.textContent = '';
    notesEl.classList.add('hidden');
  }
  const close = () => {
    updateState.dismissedTag = release.tag;
    document.removeEventListener('keydown', onKey);
    ov.classList.add('hidden');
    // 关闭或前往下载后药丸仍保持橙色，只有“暂时忽略”才恢复灰色。
    setVersionPill(release);
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey);
  $('upd-close').onclick = close;
  $('upd-ignore').onclick = () => {
    updateState.ignoredTag = release.tag;
    document.removeEventListener('keydown', onKey);
    try { chrome.storage.local.set({ [IGNORED_UPDATE_KEY]: release.tag }); } catch (_) { /* 忽略 */ }
    setVersionPill(release);
    ov.classList.add('hidden');
  };
  $('upd-go').onclick = async () => {
    const url = safeReleaseUrl(release.html_url);
    try {
      if (chrome.tabs && chrome.tabs.create) await chrome.tabs.create({ url });
      else window.open(url, '_blank');
    } catch (_) {
      try { window.open(url, '_blank'); } catch (_) { /* 打开失败时用户可手动访问 Releases 页 */ }
    }
    close();
  };
  ov.onmousedown = (e) => { if (e.target === ov) close(); };
  ov.classList.remove('hidden');
  $('upd-go').focus();
}

// 点版本号药丸就是一次手动检查：无新版也给气泡，有新版弹更新窗口。
$('ver').addEventListener('click', () => {
  checkForUpdates({ force: true, showDialog: true, showLatestToast: true });
});

// ── Init ──────────────────────────────────────────────────────
load();
