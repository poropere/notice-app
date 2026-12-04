// notice-app ページ見張り：裏で動く本体
//
// 1 分ごとに起きて、確認の時刻になった見張りだけ、今のウィンドウの裏のタブ（または最小化した
// 専用ウィンドウ）でページを開き直し、指定した場所の文字を読んで前回と比べる。変わっていたら Pushover / ntfy（設定した方）に送る。
//
// ボット対策の回避はしない：普段の Chrome でページを開くだけで、名乗り（User-Agent）は変えない。
// 確認間隔は既定 5 分・最短 1 分。403 などで読めないときは何度も開き直さず、通常の間隔で様子を見る。

import { allowedNow, intervalOf, DEFAULT_INTERVAL_MINUTES, DEFAULT_QUIET_HOURS } from "./schedule.js";

const ALARM = "notice-tick";
const LOCK_KEY = "runningSince";
const LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const PAGE_LOAD_TIMEOUT_MS = 45 * 1000;
const RENDER_WAIT_MS = 3000;          // 読み込み完了後、JavaScript の表示を待つ時間
const FIND_TIMEOUT_MS = 30 * 1000;    // 指定した場所が出てくるまで待つ時間（サイトの確認ページが済むのも待つ）
const ERROR_NOTIFY_AFTER = 3;         // 何回続けて読めなかったら知らせるか
const MISSING_CONFIRM = 2;            // 「場所が消えた」と判断するまでの回数（読み込みの遅れと区別する）
const MAX_TEXT = 300;
const MAX_LOG = 80;
const MAX_HISTORY = 1500;             // 確認ごとの履歴（1 分おき 1 件なら約 1 日分）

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
  return { server: "https://ntfy.sh", topic: "", quietHours: DEFAULT_QUIET_HOURS, openIn: "tab", ...(settings || {}) };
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

// 確認 1 回ごとに「何と読んだか」を残す（通知が来なかったとき、何を見ていたか後から分かるように）
async function addHistory(entry) {
  const { history } = await chrome.storage.local.get("history");
  const entries = history || [];
  entries.unshift({ at: Date.now(), ...entry });
  await chrome.storage.local.set({ history: entries.slice(0, MAX_HISTORY) });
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
      const interval = intervalOf(w);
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
  const result = await readPage(watch.url, watch.selector, settings.openIn || "tab");
  const label = watch.label || watch.url;
  const toSend = [];
  // 履歴に残す 1 行。result の中身と、判定がどうなったか（note）
  const hist = { id, label, ok: result.ok, status: result.status || 0, found: !!result.found, text: result.text ?? "", note: "" };

  await updateWatch(id, (w) => {
    const last = (w.last = w.last || {});
    last.checkedAt = Date.now();

    if (!result.ok) {
      hist.note = `読み取り失敗（${result.error}）`;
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
      if (last.missingCount < MISSING_CONFIRM) { // まだ確定しない（表示が遅れただけかもしれない）
        hist.note = `場所が見つからない（${last.missingCount} 回目・様子見）`;
        return;
      }
      value = null;
    }

    if (!("value" in last)) {          // 初回は記録するだけ
      last.value = value;
      last.changedAt = Date.now();
      hist.note = "初回の記録";
      return;
    }
    const prev = last.value;
    if (value === prev) { hist.note = "変化なし"; return; }

    last.value = value;
    last.changedAt = Date.now();
    hist.note = shouldNotify(w, prev, value) ? "変化あり → 通知" : "変化あり（条件に合わず通知なし）";
    if (shouldNotify(w, prev, value)) {
      toSend.push({
        title: `【見張り】${label}`,
        message: `変化前: ${show(prev)}\n変化後: ${show(value)}`,
        tags: ["eyes"],
        click: w.url,
      });
    }
  });

  await addHistory(hist);
  if (!result.ok) await addLog(`${label}: 読み取り失敗（${result.error}）`);
  for (const n of toSend) {
    try {
      await sendNotify(settings, n);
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
// 開く場所（設定の openIn）：
//   "tab"       … 今使っているウィンドウの裏のタブで開いて、読んだら閉じる（既定・Distill と同じ）
//   "minimized" … 最小化した専用ウィンドウで開く（画面のタブが増減しないが、サイトによっては読めない）
async function minimizedWindowId() {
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
    return undefined;
  }
}

async function targetWindowId(openIn) {
  if (openIn === "minimized") return minimizedWindowId();
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (win && win.id !== undefined && win.state !== "minimized") return win.id;
  } catch { /* ふつうのウィンドウが 1 つもない */ }
  const normal = (await chrome.windows.getAll({ windowTypes: ["normal"] })).find((w) => w.state !== "minimized");
  if (normal) return normal.id;
  return minimizedWindowId(); // ウィンドウが全部閉じているときだけ専用ウィンドウを使う
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readOnce(tabId, selector) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: readElement, args: [selector, MAX_TEXT] });
    return res?.result || null;
  } catch {
    return null; // ページが自分で開き直している途中など。少し待ってもう一度
  }
}

export async function readPage(url, selector, openIn = "tab") {
  let tabId;
  try {
    const windowId = await targetWindowId(openIn);
    const tab = await chrome.tabs.create({ url, active: false, ...(windowId !== undefined ? { windowId } : {}) });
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

    // 指定した場所が出てくるまで待つ。
    // サイトによっては最初に「確認用のページ」を 403 付きで返し、ブラウザの確認が済むと自分で
    // 本物のページを開き直す。そのため 403 が見えてもすぐにはあきらめず、時間いっぱい待つ。
    let info = null;
    const findStart = Date.now();
    for (;;) {
      const t = await chrome.tabs.get(tabId);
      const r = t.status === "complete" ? await readOnce(tabId, selector) : null;
      if (r) info = r;
      if (info && info.found && info.status < 400) break;
      if (Date.now() - findStart > FIND_TIMEOUT_MS) break;
      await sleep(1500);
    }
    if (!info) return { ok: false, error: "ページを読めませんでした" };
    if (info.status >= 400) {
      return { ok: false, error: `HTTP ${info.status}（${Math.round(FIND_TIMEOUT_MS / 1000)} 秒待ってもページが開けませんでした）` };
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

// ------------------------------------------------------------------ 通知（Pushover / ntfy）
// 設定されている送り先すべてに送る。片方が失敗しても、もう片方には送る。
export function notifyTargets(settings) {
  const targets = [];
  if (settings.pushoverUser && settings.pushoverToken) targets.push("Pushover");
  if (settings.topic && settings.ntfyEnabled !== false) targets.push("ntfy");
  return targets;
}

export async function sendNotify(settings, n) {
  const targets = notifyTargets(settings);
  if (!targets.length) throw new Error("通知先が設定されていません（設定画面で Pushover か ntfy を入力してください）");
  const errors = [];
  for (const t of targets) {
    try {
      if (t === "Pushover") await sendPushover(settings, n);
      else await sendNtfy(settings, n);
    } catch (e) {
      errors.push(`${t}: ${e.message}`);
    }
  }
  if (errors.length === targets.length) throw new Error(errors.join(" / "));
  if (errors.length) console.warn("一部の通知に失敗:", errors.join(" / "));
}

async function sendPushover(settings, { title, message, click }) {
  const body = new URLSearchParams({
    token: settings.pushoverToken,
    user: settings.pushoverUser,
    title: String(title).slice(0, 250),
    message: String(message || " ").slice(0, 1024),
    priority: "0",
  });
  if (click) {
    body.set("url", click.slice(0, 512));
    body.set("url_title", "ページを開く");
  }
  const resp = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body });
  if (!resp.ok) throw new Error(`Pushover が HTTP ${resp.status} を返しました`);
}

async function sendNtfy(settings, { title, message, tags, click }) {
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
        intervalMinutes: DEFAULT_INTERVAL_MINUTES,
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
      await sendNotify(await getSettings(), {
        title: "【見張り】テスト通知",
        message: "Chrome の見張り機能から iPhone に届いていれば設定完了です。",
        tags: ["white_check_mark"],
      });
      return "sent";
    default:
      throw new Error(`不明な依頼: ${msg.type}`);
  }
}
