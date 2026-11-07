'use strict';

const DEFAULT_REMINDERS = [
  { time: '08:30', enabled: true,  templateId: 'post' },
  { time: '11:00', enabled: true,  templateId: 'post' },
  { time: '16:00', enabled: true,  templateId: 'post' },
  { time: '19:00', enabled: true,  templateId: 'post' },
  { time: '22:30', enabled: true,  templateId: 'post' },
];

const TEMPLATES = {
  post:    { emoji: '📝', title: '该发帖啦！',   body: '记得今天的 Facebook 内容更新哦~', editable: true },
  checkin: { emoji: '✅', title: '打卡时间到！', body: '坚持打卡，记录美好的今天' },
};

const TEMPLATE_IDS = ['post', 'checkin', 'custom'];
const MAX_REMINDERS = 1440; // 一天最多 1440 个不同分钟；超过的部分只取前 1440 个
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 1000;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function isValidTime(s) {
  return typeof s === 'string' && TIME_RE.test(s);
}

// 存储里的数据可能被损坏或篡改：只接受形状正确的提醒，
// 时间非法、模板未知、字段类型不对的条目一律丢弃或修正，
// 绝不让一条坏数据拖垮全部闹钟。空结果回退到默认提醒。
function normalizeReminders(raw) {
  if (!Array.isArray(raw)) return DEFAULT_REMINDERS.slice();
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
  if (!out.length) return DEFAULT_REMINDERS.slice();
  out.sort((a, b) => a.time.localeCompare(b.time));
  return out;
}

// Reminders live in local storage (about 10MB, no practical cap on count).
// One-time migration from the old synced copy (8KB per-item limit).
async function getReminders() {
  const { reminders } = await chrome.storage.local.get('reminders');
  if (reminders !== undefined) return normalizeReminders(reminders);
  const old = await chrome.storage.sync.get('reminders');
  if (old.reminders !== undefined) {
    const list = normalizeReminders(old.reminders);
    try {
      await chrome.storage.local.set({ reminders: list });
      // 迁移成功后删掉旧的同步副本：提醒内容只留本机一份，不再同步。
      await chrome.storage.sync.remove('reminders');
    } catch (_) { /* 迁移写失败时下次再试，旧副本留着不丢数据 */ }
    return list;
  }
  return DEFAULT_REMINDERS.slice();
}

function getPeriod(t) {
  const h = parseInt((t || '0').split(':')[0], 10);
  if (h < 6)  return '凌晨';
  if (h < 9)  return '早上';
  if (h < 12) return '上午';
  if (h < 14) return '中午';
  if (h < 18) return '下午';
  if (h < 20) return '傍晚';
  if (h < 23) return '晚上';
  return '深夜';
}

// ── Alarm setup ──────────────────────────────────────────────
// 看门狗闹钟：每 30 分钟自检一次，闹钟丢了自动补建，错过的提醒补发。
const WATCHDOG_ALARM = 'watchdog';
const WATCHDOG_PERIOD_MIN = 30;
const CATCHUP_WINDOW_MIN = 30; // 错过 30 分钟内的提醒才补发
const LAST_NOTIF_KEY = 'ra_last_notification';
const NOTIFIED_KEY = 'ra_notified_today';

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 本次通知记一笔：用于状态行的“上次提醒”和补发去重（同一天同一时间只补发一次）。
async function recordNotification(timeStr) {
  try {
    const today = todayStr();
    const rec = (await chrome.storage.local.get(NOTIFIED_KEY))[NOTIFIED_KEY];
    const list = rec && rec.date === today && Array.isArray(rec.times) ? rec.times.slice() : [];
    if (!list.includes(timeStr)) list.push(timeStr);
    await chrome.storage.local.set({
      [NOTIFIED_KEY]: { date: today, times: list.slice(-1440) },
      [LAST_NOTIF_KEY]: { time: timeStr, at: Date.now() },
    });
  } catch (_) { /* 记录失败不影响本次通知 */ }
}

async function wasNotifiedToday(timeStr) {
  try {
    const rec = (await chrome.storage.local.get(NOTIFIED_KEY))[NOTIFIED_KEY];
    return !!rec && rec.date === todayStr() && Array.isArray(rec.times) && rec.times.includes(timeStr);
  } catch (_) { return false; }
}

async function createReminderAlarm(r) {
  const [hh, mm] = r.time.split(':').map(Number);
  const now = new Date();
  const target = new Date();
  target.setHours(hh, mm, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  const delayInMinutes = (target - now) / 60000;
  const name = 'reminder_' + r.time.replace(':', '-');
  await chrome.alarms.create(name, { delayInMinutes, periodInMinutes: 1440 });
}

async function ensureWatchdog() {
  const alarms = await chrome.alarms.getAll();
  if (!alarms.some((a) => a.name === WATCHDOG_ALARM)) {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: WATCHDOG_PERIOD_MIN });
  }
}

async function setupAlarms() {
  // 只清提醒/稍后闹钟，看门狗闹钟留着（旧版 clearAll 会把它一起清掉）。
  const alarms = await chrome.alarms.getAll();
  for (const a of alarms) {
    if (a.name.startsWith('reminder_') || a.name.startsWith('snooze_')) {
      await chrome.alarms.clear(a.name);
    }
  }
  const reminders = await getReminders();
  for (const r of reminders) {
    if (!r.enabled) continue;
    await createReminderAlarm(r);
  }
  await ensureWatchdog();
}

// 自检：补建丢了的提醒闹钟；补发 30 分钟内错过且今天还没通知过的提醒。
async function healthCheck() {
  const reminders = await getReminders();
  const alarms = await chrome.alarms.getAll();
  const names = new Set(alarms.map((a) => a.name));
  let fixed = 0;
  for (const r of reminders) {
    if (!r.enabled) continue;
    const name = 'reminder_' + r.time.replace(':', '-');
    if (!names.has(name)) {
      await createReminderAlarm(r);
      fixed++;
    }
  }
  if (!names.has(WATCHDOG_ALARM)) {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: WATCHDOG_PERIOD_MIN });
  }
  const now = new Date();
  for (const r of reminders) {
    if (!r.enabled) continue;
    const [hh, mm] = r.time.split(':').map(Number);
    const target = new Date();
    target.setHours(hh, mm, 0, 0);
    const diffMin = (now - target) / 60000;
    if (diffMin >= 0 && diffMin <= CATCHUP_WINDOW_MIN && !(await wasNotifiedToday(r.time))) {
      await showNotification(r.time);
    }
  }
  return { fixed };
}

chrome.runtime.onInstalled.addListener(async () => {
  const reminders = await getReminders();
  await chrome.storage.local.set({ reminders });
  await setupAlarms();
});

chrome.runtime.onStartup.addListener(async () => {
  await setupAlarms();
  await healthCheck();
});

// ── Alarm handler ────────────────────────────────────────────
// 闹钟名只接受严格的形状，避免被篡改的闹钟名带出非法时间。
const REMINDER_ALARM_RE = /^reminder_(\d{2})-(\d{2})$/;
const SNOOZE_ALARM_RE = /^snooze_(\d{2})-(\d{2})_/;
function alarmTimeStr(alarmName) {
  let m = REMINDER_ALARM_RE.exec(alarmName);
  if (m) {
    const t = `${m[1]}:${m[2]}`;
    return isValidTime(t) ? t : null;
  }
  m = SNOOZE_ALARM_RE.exec(alarmName);
  if (m) {
    const t = `${m[1]}:${m[2]}`;
    return isValidTime(t) ? t : null;
  }
  return null;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === WATCHDOG_ALARM) {
    await healthCheck();
    return;
  }
  const timeStr = alarmTimeStr(alarm.name);
  if (timeStr) showNotification(timeStr);
});

// ── Notification ─────────────────────────────────────────────
// 通知 id 到时间的映射只存在本地存储里；通知被点掉、按按钮或被系统
// 关闭时都要清掉对应条目，避免映射无限攒下去。
const NOTIF_KEY_RE = /^fbr_\d{2}-\d{2}_\d+$/;
const NOTIF_KEY_MAX = 20;
const NOTIF_KEY_TTL_MS = 24 * 3600 * 1000;

async function pruneNotifKeys() {
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => NOTIF_KEY_RE.test(k));
    if (keys.length <= NOTIF_KEY_MAX) return;
    const withTs = keys.map((k) => {
      const ts = Number(k.split('_').pop());
      return { k, ts: Number.isFinite(ts) ? ts : 0 };
    }).sort((a, b) => a.ts - b.ts);
    const stale = withTs.filter((x) => Date.now() - x.ts > NOTIF_KEY_TTL_MS).map((x) => x.k);
    const over = withTs.slice(0, withTs.length - NOTIF_KEY_MAX).map((x) => x.k);
    const remove = [...new Set([...stale, ...over])];
    if (remove.length) await chrome.storage.local.remove(remove);
  } catch (_) { /* 清理失败不影响本次通知 */ }
}

async function showNotification(timeStr) {
  const reminders = await getReminders();
  const reminder = reminders.find(r => r.time === timeStr) || {};
  const tplId = reminder.templateId || 'post';

  let tpl;
  if (tplId === 'custom') {
    tpl = {
      emoji: '🖊️',
      title: (typeof reminder.customTitle === 'string' && reminder.customTitle) ? reminder.customTitle.slice(0, MAX_TITLE_CHARS) : '自定义提醒',
      body:  (typeof reminder.customBody === 'string' ? reminder.customBody : '').slice(0, MAX_BODY_CHARS),
    };
  } else {
    const base = TEMPLATES[tplId] || TEMPLATES.post;
    // Editable presets (发帖提醒) may carry a per-time-point override of title / body
    const ov = !!base.editable;
    tpl = {
      emoji: base.emoji,
      title: ov && reminder.customTitle !== undefined ? String(reminder.customTitle).slice(0, MAX_TITLE_CHARS) : base.title,
      body:  ov && reminder.customBody  !== undefined ? String(reminder.customBody).slice(0, MAX_BODY_CHARS)  : base.body,
    };
  }

  const notifId = 'fbr_' + timeStr.replace(':', '-') + '_' + Date.now();
  const period  = getPeriod(timeStr);

  await pruneNotifKeys();
  chrome.notifications.create(notifId, {
    type:    'basic',
    iconUrl: 'icons/icon128.png',
    title:   tpl.emoji + ' ' + tpl.title,
    // Newlines are flattened so the text fills the notification's 4 visible lines
    message: `现在是${period} ${timeStr}，${(tpl.body || '').replace(/\s*[\r\n]+\s*/g, ' ')}`,
    buttons: [
      { title: '3 分钟后提醒' },
      { title: '5 分钟后提醒' },
    ],
    requireInteraction: true,
    priority: 2,
  });
  chrome.storage.local.set({ [notifId]: timeStr });
  await recordNotification(timeStr);
}

// 测试通知用的示例内容：一条提醒都没有时发这个。
async function showSampleNotification() {
  const notifId = 'fbr_test_' + Date.now();
  chrome.notifications.create(notifId, {
    type:    'basic',
    iconUrl: 'icons/icon128.png',
    title:   '🔔 测试通知',
    message: '提醒功能正常，这是一条测试通知。',
    requireInteraction: true,
    priority: 2,
  });
  await recordNotification('test');
}

// 测试通知：权限关了直接报错，不白发；否则随机抽一条已开启的提醒发出来，
// 没有已开启的就抽全部，没有任何提醒就发示例通知。
async function testNotification() {
  const level = await new Promise((resolve) => {
    try {
      if (chrome.notifications && chrome.notifications.getPermissionLevel) {
        chrome.notifications.getPermissionLevel((l) => resolve(l));
      } else resolve('granted');
    } catch (_) { resolve('granted'); }
  });
  if (level === 'denied') return { ok: false, error: 'permission_denied' };
  const reminders = await getReminders();
  const enabled = reminders.filter((r) => r.enabled);
  const pool = enabled.length ? enabled : reminders;
  if (!pool.length) {
    await showSampleNotification();
    return { ok: true, sample: true };
  }
  const pick = pool[Math.floor(Math.random() * pool.length)];
  await showNotification(pick.time);
  return { ok: true, time: pick.time, sample: false };
}

// 状态行：先自检一次，再返回下次提醒、上次提醒、闹钟是否齐全、通知权限。
async function getStatus() {
  await healthCheck();
  const reminders = await getReminders();
  const alarms = await chrome.alarms.getAll();
  const names = new Set(alarms.map((a) => a.name));
  const enabled = reminders.filter((r) => r.enabled);
  const alarmsOk = enabled.every((r) => names.has('reminder_' + r.time.replace(':', '-')));
  const now = new Date();
  let next = null;
  for (const r of enabled) {
    const [hh, mm] = r.time.split(':').map(Number);
    const t = new Date();
    t.setHours(hh, mm, 0, 0);
    if (t <= now) t.setDate(t.getDate() + 1);
    if (!next || t < next.when) {
      next = { time: r.time, when: t.getTime(), today: t.getDate() === now.getDate() };
    }
  }
  const last = (await chrome.storage.local.get(LAST_NOTIF_KEY))[LAST_NOTIF_KEY] || null;
  const permission = await new Promise((resolve) => {
    try {
      if (chrome.notifications && chrome.notifications.getPermissionLevel) {
        chrome.notifications.getPermissionLevel((l) => resolve(l));
      } else resolve('granted');
    } catch (_) { resolve('granted'); }
  });
  return { next, last, alarmsOk, permission, enabledCount: enabled.length, totalCount: reminders.length };
}

// ── Notification interactions ─────────────────────────────────
chrome.notifications.onButtonClicked.addListener(async (notifId, btnIdx) => {
  const data    = await chrome.storage.local.get(notifId);
  const timeStr = data[notifId];
  // 映射丢了（例如存储被清理）就不建“00:00”的幽灵稍后提醒。
  if (!isValidTime(timeStr)) {
    chrome.notifications.clear(notifId);
    chrome.storage.local.remove(notifId);
    return;
  }
  const minutes = btnIdx === 1 ? 5 : 3;
  const snoozeId = 'snooze_' + timeStr.replace(':', '-') + '_' + Date.now();
  chrome.alarms.create(snoozeId, { delayInMinutes: minutes });
  chrome.notifications.clear(notifId);
  chrome.storage.local.remove(notifId);
});

chrome.notifications.onClicked.addListener((notifId) => {
  chrome.notifications.clear(notifId);
  chrome.storage.local.remove(notifId);
});

chrome.notifications.onClosed.addListener((notifId) => {
  chrome.storage.local.remove(notifId);
});

// ── Update check (GitHub Releases) ───────────────────────────
// 只请求公开的 Release 信息，不发送任何提醒内容或个人信息；
// 返回的字段经过白名单与长度校验。自动检查与手动检查的规则见 popup.js。
const UPDATE_REPO_OWNER = 'bstbuku-ship-it';
const UPDATE_REPO_NAME = 'Reminder-Assistant';
const UPDATE_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;
const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;
const CACHE_KEY = 'ra_update_cache';
const RATELIMIT_KEY = 'ra_update_ratelimit_until';
const CACHE_TTL_MS = 6 * 3600 * 1000; // 6 小时
const FORCE_THROTTLE_MS = 10000; // 手动检查至少间隔 10 秒
const MAX_BACKOFF_MS = 3600 * 1000; // 限流退避最多 1 小时
const MAX_TAG_LEN = 100;
const MAX_NAME_LEN = 500;
const MAX_BODY_LEN = 20000;
const MAX_URL_LEN = 2048;

let lastForceAt = 0;

// "v3.0" / "3.0" / "v1.2.3" -> [3,0,0] / [1,2,3]；非法返回 null。
// 每段最多 9 位数字，锚定整串匹配，避免 "3.0abc"、"3.0.1.2" 被当成合法版本号。
function parseVersion(tag) {
  if (typeof tag !== 'string') return null;
  const m = tag.trim().replace(/^v/i, '').match(/^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

// 发布页链接只接受本仓库的 releases 地址，其余一律用固定 Releases 首页兜底。
// 仓库名大小写以 GitHub 实际返回为准，这里按小写比较，避免大小写差异误判。
function safeReleaseUrl(raw) {
  try {
    const u = new URL(raw);
    const prefix = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/`.toLowerCase();
    if (u.origin === 'https://github.com' && u.pathname.toLowerCase().startsWith(prefix)) {
      return u.href.slice(0, MAX_URL_LEN);
    }
  } catch (_) { /* 不是合法 URL，用兜底 */ }
  return UPDATE_RELEASES_URL;
}

function sanitizeRelease(data) {
  if (!data || typeof data !== 'object') return null;
  // 接受 GitHub API 的 tag_name，也接受已缓存过的 tag（本函数对缓存再校验时是幂等的）。
  const rawTag = typeof data.tag_name === 'string' ? data.tag_name : (typeof data.tag === 'string' ? data.tag : null);
  if (!rawTag || !parseVersion(rawTag)) return null;
  const tag = rawTag.slice(0, MAX_TAG_LEN);
  const name = typeof data.name === 'string' ? data.name.slice(0, MAX_NAME_LEN) : tag;
  const body = typeof data.body === 'string' ? data.body.slice(0, MAX_BODY_LEN) : '';
  return { tag, name, body, html_url: safeReleaseUrl(data.html_url) };
}

function rateLimitErrorMessage(status, data, headers) {
  const msg = data && typeof data.message === 'string' ? data.message.slice(0, 200) : '';
  let resetMs = 0;
  const reset = headers.get('x-ratelimit-reset');
  if (reset && Number.isFinite(Number(reset))) resetMs = Number(reset) * 1000;
  const retryAfter = headers.get('retry-after');
  if (!resetMs && retryAfter && Number.isFinite(Number(retryAfter))) resetMs = Date.now() + Number(retryAfter) * 1000;
  const until = resetMs ? Math.min(resetMs, Date.now() + MAX_BACKOFF_MS) : Date.now() + 60000;
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return { until, text: `GitHub 返回 ${status}（API 调用次数已用完，约 ${minutes} 分钟后恢复${msg ? `：${msg}` : ''}）` };
}

async function checkRelease(force) {
  const now = Date.now();
  const cachedRaw = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
  // 缓存也要重新校验：存储里的记录可能被损坏或篡改，不能直接信任上次存的形状。
  const cached = cachedRaw && cachedRaw.release && typeof cachedRaw.checkedAt === 'number'
    ? { release: sanitizeRelease(cachedRaw.release), checkedAt: cachedRaw.checkedAt }
    : null;
  const rateLimitUntil = Number((await chrome.storage.local.get(RATELIMIT_KEY))[RATELIMIT_KEY]) || 0;

  if (force && now - lastForceAt < FORCE_THROTTLE_MS && cached && cached.release) {
    return cached.release; // 10 秒节流：直接用缓存，不再发请求
  }
  if (!force && cached && cached.release && now - cached.checkedAt < CACHE_TTL_MS) {
    return cached.release; // 6 小时缓存
  }
  if (rateLimitUntil > now) {
    if (cached && cached.release) return cached.release; // 退避期内用缓存，不再发请求
    throw new Error(`GitHub API 调用次数已用完，约 ${Math.max(1, Math.ceil((rateLimitUntil - now) / 60000))} 分钟后恢复`);
  }

  if (force) lastForceAt = now;

  let res;
  try {
    // 15 秒超时：请求挂起时不让扩展页面的查询永远等不到回复（页面侧另有 20 秒超时兜底）。
    const timeoutSignal = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
      ? AbortSignal.timeout(15000)
      : undefined;
    res = await fetch(UPDATE_API_URL, {
      signal: timeoutSignal,
      headers: {
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'reminder-assistant-update-check'
      }
    });
  } catch (err) {
    throw new Error(`无法连接 GitHub：${err && err.message ? err.message : String(err)}`);
  }

  if (res.status === 404) {
    await chrome.storage.local.remove(RATELIMIT_KEY);
    return null; // 还没有任何 Release
  }
  if (res.status === 403 || res.status === 429) {
    let data = null;
    try { data = await res.json(); } catch (_) { /* 只有状态码也够用 */ }
    const info = rateLimitErrorMessage(res.status, data, res.headers);
    await chrome.storage.local.set({ [RATELIMIT_KEY]: info.until });
    throw new Error(info.text);
  }
  if (!res.ok) {
    throw new Error(`GitHub 返回 ${res.status}`);
  }

  await chrome.storage.local.remove(RATELIMIT_KEY);
  let data;
  try { data = await res.json(); } catch (_) { return null; }
  const release = sanitizeRelease(data);
  if (release) {
    await chrome.storage.local.set({ [CACHE_KEY]: { release, checkedAt: Date.now() } });
  }
  return release;
}

// ── Message from popup ───────────────────────────────────────
// 只回答本扩展自己的页面：sender.id 必须是本扩展的 id。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'RESET_ALARMS') {
    if (!sender || sender.id !== chrome.runtime.id) return;
    setupAlarms().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'TEST_NOTIFICATION') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝：发送方不是本扩展' });
      return;
    }
    testNotification()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true; // 异步回复
  }
  if (msg.type === 'GET_STATUS') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝：发送方不是本扩展' });
      return;
    }
    getStatus()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true; // 异步回复
  }
  if (msg.type === 'checkUpdate') {
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝：发送方不是本扩展' });
      return;
    }
    checkRelease(!!msg.force)
      .then((release) => sendResponse({ ok: true, release }))
      .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true; // 异步回复
  }
});
