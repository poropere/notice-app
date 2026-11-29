// notice-app ページ見張り：裏で動く本体
//
// 1 分ごとに起きて、確認の時刻になった見張りだけ、最小化した専用ウィンドウで
// ページを開き直し、指定した場所の文字を読んで前回と比べる。変わっていたら ntfy に送る。
//
// ボット対策の回避はしない：普段の Chrome でページを開くだけで、名乗り（User-Agent）は変えない。
// 確認間隔は最短 5 分。403 などで読めないときは何度も開き直さず、通常の間隔で様子を見る。

import { allowedNow, MIN_INTERVAL_MINUTES, DEFAULT_QUIET_HOURS } from "./schedule.js";

const ALARM = "notice-tick";
const LOCK_KEY = "runningSince";
const LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const PAGE_LOAD_TIMEOUT_MS = 45 * 1000;
const RENDER_WAIT_MS = 3000;          // 読み込み完了後、JavaScript の表示を待つ時間
const FIND_TIMEOUT_MS = 15 * 1000;    // 指定した場所が出てくるまで待つ時間
const ERROR_NOTIFY_AFTER = 3;         // 何回続けて読めなかったら知らせるか
const MISSING_CONFIRM = 2;            // 「場所が消えた」と判断するまでの回数（読み込みの遅れと区別する）
const MAX_TEXT = 300;
const MAX_LOG = 80;

// ------------------------------------------------------------------ 起動
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
ensureAlarm();

async function ensureAlarm() {
  const a = await chrome.alarms.get(ALARM);
  if (!a) await chrome.alarms.create(ALARM, { periodInMinutes: 1, delayInMinutes: 0.1 });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) runDue({ force: false }).catch((e) => addLog(`エラー: ${e.message}`));
});

// ------------------------------------------------------------------ 保存データ
export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { server: "https://ntfy.sh", topic: "", quietHours: DEFAULT_QUIET_HOURS, ...(settings || {}) };
}

async function getWatches() {
  const { watches } = await chrome.storage.local.get("watches");
  return watches || [];
}

// 見張り 1 件を書き換える（設定画面で同時に編集されても他の項目を消さないよう、毎回読み直す）
async function updateWatch(id, fn) {
  const watches = await getWatches();
  const w = watches.find((x) => x.id === id);
  if (!w) return null;
  fn(w);
  await chrome.storage.local.set({ watches });
  return w;
}

async function addLog(text) {
  const { log } = await chrome.storage.local.get("log");
  const entries = log || [];
  entries.unshift({ at: Date.now(), text });
  await chrome.storage.local.set({ log: entries.slice(0, MAX_LOG) });
}

// ------------------------------------------------------------------ 定期確認
async function runDue({ force, onlyId } = {}) {
  const session = await chrome.storage.session.get(LOCK_KEY);
  if (session[LOCK_KEY] && Date.now() - session[LOCK_KEY] < LOCK_TIMEOUT_MS) return "busy";
  await chrome.storage.session.set({ [LOCK_KEY]: Date.now() });
  try {
    const settings = await getSettings();
    const now = Date.now();
    const due = (await getWatches()).filter((w) => {
      if (onlyId) return w.id === onlyId;
      if (w.enabled === false) return false;
      if (force) return true;
      const interval = Math.max(Number(w.intervalMinutes) || MIN_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES);
      const last = w.last?.checkedAt || 0;
      if (now - last < interval * 60 * 1000 - 30 * 1000) return false;
      return allowedNow(w, settings);
    });
    for (const w of due) {
      await checkWatch(w.id, settings);
      await chrome.storage.session.set({ [LOCK_KEY]: Date.now() });
    }
    return `checked ${due.length}`;
  } finally {
    await chrome.storage.session.remove(LOCK_KEY);
  }
}

async function checkWatch(id, settings) {
  const watch = (await getWatches()).find((w) => w.id === id);
  if (!watch) return;
  const result = await readPage(watch.url, watch.selector);
  const label = watch.label || watch.url;
  const toSend = [];

  await updateWatch(id, (w) => {
    const last = (w.last = w.last || {});
    last.checkedAt = Date.now();

    if (!result.ok) {
      last.errorCount = (last.errorCount || 0) + 1;
      last.error = result.error;
      if (last.errorCount === ERROR_NOTIFY_AFTER) {
        toSend.push({
          title: `【見張り】${label}：読み取れません`,
          message: `${ERROR_NOTIFY_AFTER} 回続けて読み取れませんでした（${result.error}）。` +
            "回復したらもう一度お知らせします。",
          tags: ["warning"],
        });
        last.notifiedError = true;
      }
      return;
    }

    if (last.notifiedError) {
      toSend.push({ title: `【見張り】${label}：読み取れるようになりました`, message: "見張りを再開しました。", tags: ["white_check_mark"] });
    }
    last.errorCount = 0;
    last.error = "";
    last.notifiedError = false;
    last.title = result.title;

    let value;
    if (result.found) {
      last.missingCount = 0;
      value = result.text;
    } else {
      last.missingCount = (last.missingCount || 0) + 1;
      if (last.missingCount < MISSING_CONFIRM) return; // まだ確定しない（表示が遅れただけかもしれない）
      value = null;
    }

    if (!("value" in last)) {          // 初回は記録するだけ
      last.value = value;
      last.changedAt = Date.now();
      return;
    }
    const prev = last.value;
    if (value === prev) return;

    last.value = value;
    last.changedAt = Date.now();
    if (shouldNotify(w, prev, value)) {
      toSend.push({
        title: `【見張り】${label}`,
        message: `変化前: ${show(prev)}\n変化後: ${show(value)}`,
        tags: ["eyes"],
        click: w.url,
      });
    }
  });

  if (!result.ok) await addLog(`${label}: 読み取り失敗（${result.error}）`);
  for (const n of toSend) {
    try {
      await sendNtfy(settings, n);
      await addLog(`${label}: 通知しました「${n.title}」`);
    } catch (e) {
      await addLog(`${label}: 通知の送信に失敗（${e.message}）`);
    }
  }
}

function has(text, keyword) {
  return text !== null && text !== undefined && keyword && text.includes(keyword);
}

function shouldNotify(w, prev, value) {
  const kw = (w.keyword || "").trim();
  switch (w.condition) {
    case "appear": return kw ? has(value, kw) && !has(prev, kw) : true;
    case "disappear": return kw ? has(prev, kw) && !has(value, kw) : true;
    default: return true; // change：少しでも変わったら
  }
}

function show(v) {
  if (v === null || v === undefined) return "（その場所が見つかりません）";
  return v === "" ? "（空欄）" : v;
}

// ------------------------------------------------------------------ ページを開いて読む
async function workWindowId() {
  const { workWindow } = await chrome.storage.session.get("workWindow");
  if (workWindow) {
    try {
      await chrome.windows.get(workWindow);
      return workWindow;
    } catch { /* 閉じられていたら作り直す */ }
  }
  try {
    const win = await chrome.windows.create({ url: "about:blank", state: "minimized" });
    await chrome.storage.session.set({ workWindow: win.id });
    return win.id;
  } catch {
    return undefined; // 作れなければ今のウィンドウの裏のタブで開く
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function readPage(url, selector) {
  let tabId;
  try {
    const windowId = await workWindowId();
    const tab = await chrome.tabs.create({ url, active: false, ...(windowId ? { windowId } : {}) });
    tabId = tab.id;

    // 読み込み完了を待つ（1 秒ごとに様子を見る）
    const start = Date.now();
    for (;;) {
      const t = await chrome.tabs.get(tabId);
      if (t.status === "complete") break;
      if (Date.now() - start > PAGE_LOAD_TIMEOUT_MS) return { ok: false, error: "読み込みが終わりませんでした" };
      await sleep(1000);
    }
    await sleep(RENDER_WAIT_MS);

    // 指定した場所が出てくるまで待つ
    let info;
    const findStart = Date.now();
    for (;;) {
      const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: readElement, args: [selector, MAX_TEXT] });
      info = res?.result;
      if (!info) return { ok: false, error: "ページを読めませんでした" };
      if (info.status >= 400) return { ok: false, error: `HTTP ${info.status}（サイトに拒否されました）` };
      if (info.found || Date.now() - findStart > FIND_TIMEOUT_MS) break;
      await sleep(1500);
    }
    if (!info.found && info.bodyLength < 200) {
      return { ok: false, error: "ページがほとんど空でした" };
    }
    return { ok: true, ...info };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (tabId !== undefined) chrome.tabs.remove(tabId).catch(() => {});
  }
}

// ページの中で実行される（ここから外の変数は使えない）
function readElement(selector, maxText) {
  const nav = performance.getEntriesByType("navigation")[0];
  const status = (nav && nav.responseStatus) || 0;
  const bodyText = document.body ? document.body.innerText : "";
  let el = null;
  try { el = document.querySelector(selector); } catch { /* 書き間違いのセレクタ */ }
  const raw = el ? (el.innerText || el.value || el.getAttribute("aria-label") || "") : "";
  return {
    status,
    title: document.title.slice(0, 80),
    found: !!el,
    text: raw.replace(/\s+/g, " ").trim().slice(0, maxText),
    bodyLength: bodyText.length,
  };
}

// ------------------------------------------------------------------ ntfy
export async function sendNtfy(settings, { title, message, tags, click }) {
  if (!settings.topic) throw new Error("ntfy のトピックが設定されていません（設定画面で入力してください）");
  const server = (settings.server || "https://ntfy.sh").replace(/\/+$/, "");
  const payload = { topic: settings.topic, title, message, priority: 4, tags: tags || ["eyes"] };
  if (click) {
    payload.click = click;
    payload.actions = [{ action: "view", label: "ページを開く", url: click }];
  }
  const resp = await fetch(server, { method: "POST", body: JSON.stringify(payload) });
  if (!resp.ok) throw new Error(`ntfy が HTTP ${resp.status} を返しました`);
}

// ------------------------------------------------------------------ 画面からの依頼
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handle(msg, sender).then(
    (r) => sendResponse({ ok: true, result: r }),
    (e) => sendResponse({ ok: false, error: e.message }),
  );
  return true; // 返事は後で送る
});

async function handle(msg, sender) {
  switch (msg.type) {
    case "addWatch": {
      const watches = await getWatches();
      const w = {
        id: crypto.randomUUID(),
        label: (msg.label || "").trim() || msg.title || msg.url,
        url: msg.url,
        selector: msg.selector,
        condition: "change",
        keyword: "",
        intervalMinutes: MIN_INTERVAL_MINUTES,
        timeMode: "default",
        activeHours: "",
        quietHours: "",
        enabled: true,
        createdAt: Date.now(),
        // 選んだ時点の文字を最初の記録にする（追加しただけでは通知しない）
        last: { value: msg.text, changedAt: Date.now(), checkedAt: Date.now(), title: msg.title },
      };
      watches.push(w);
      await chrome.storage.local.set({ watches });
      await addLog(`${w.label}: 見張りを追加しました（今の表示「${show(msg.text)}」）`);
      return w.id;
    }
    case "checkNow":
      return runDue({ force: true, onlyId: msg.id });
    case "checkAll":
      return runDue({ force: true });
    case "testNotify":
      await sendNtfy(await getSettings(), {
        title: "【見張り】テスト通知",
        message: "Chrome の見張り機能から iPhone に届いていれば設定完了です。",
        tags: ["white_check_mark"],
      });
      return "sent";
    default:
      throw new Error(`不明な依頼: ${msg.type}`);
  }
}
