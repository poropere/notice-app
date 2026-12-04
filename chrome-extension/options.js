import { parseRange, describeTime, DEFAULT_QUIET_HOURS, MIN_INTERVAL_MINUTES, DEFAULT_INTERVAL_MINUTES, intervalOf, loadSecondsPerMinute } from "./schedule.js";

const $ = (id) => document.getElementById(id);

function flash(text) {
  const f = $("flash");
  f.textContent = text;
  f.style.display = "block";
  clearTimeout(flash.t);
  flash.t = setTimeout(() => (f.style.display = "none"), 2500);
}

function fmtTime(ms) {
  if (!ms) return "まだ";
  return new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res || !res.ok) throw new Error(res ? res.error : "拡張と通信できません");
  return res.result;
}

// ------------------------------------------------------------------ 通知先の設定
async function loadSettings() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  $("server").value = settings.server || "https://ntfy.sh";
  $("topic").value = settings.topic || "";
  $("pushoverUser").value = settings.pushoverUser || "";
  $("pushoverToken").value = settings.pushoverToken || "";
  $("ntfyEnabled").checked = settings.ntfyEnabled !== false;
  $("quietHours").value = settings.quietHours ?? DEFAULT_QUIET_HOURS;
  $("openIn").value = settings.openIn || "tab";
}

$("save").addEventListener("click", async () => {
  const quietHours = $("quietHours").value.trim();
  try {
    parseRange(quietHours);
  } catch (e) {
    flash(e.message);
    return;
  }
  for (const [id, name] of [["pushoverUser", "User Key"], ["pushoverToken", "API Token"]]) {
    const v = $(id).value.trim();
    if (v && !/^[A-Za-z0-9]{30}$/.test(v)) {
      flash(`Pushover の ${name} は英数字 30 文字です（今は ${v.length} 文字）。コピーし直してください`);
      return;
    }
  }
  const { settings = {} } = await chrome.storage.local.get("settings");
  await chrome.storage.local.set({
    settings: { ...settings, server: $("server").value.trim() || "https://ntfy.sh", topic: $("topic").value.trim(), pushoverUser: $("pushoverUser").value.trim(), pushoverToken: $("pushoverToken").value.trim(), ntfyEnabled: $("ntfyEnabled").checked, quietHours, openIn: $("openIn").value },
  });
  flash("保存しました");
});

$("test").addEventListener("click", async () => {
  try {
    await send({ type: "testNotify" });
    flash("テスト通知を送りました。iPhone を確認してください");
  } catch (e) {
    flash(`送れませんでした：${e.message}`);
  }
});

$("checkAll").addEventListener("click", async () => {
  flash("確認しています（1 件 20 秒ほど）…");
  try {
    const r = await send({ type: "checkAll" });
    flash(r === "busy" ? "ほかの確認が動いています。少し待ってからもう一度" : "確認しました");
  } catch (e) {
    flash(`エラー：${e.message}`);
  }
});

// ------------------------------------------------------------------ 見張りの一覧
async function saveWatch(id, patch) {
  const { watches = [] } = await chrome.storage.local.get("watches");
  const w = watches.find((x) => x.id === id);
  if (!w) return;
  Object.assign(w, patch);
  await chrome.storage.local.set({ watches });
}

async function renderList() {
  const { watches = [], settings = {} } = await chrome.storage.local.get(["watches", "settings"]);
  const list = $("list");
  if (!watches.length) {
    list.innerHTML = '<p class="hint">まだありません。</p>';
    return;
  }
  // 入力中の欄があれば、書き換えで入力が消えないよう描き直さない
  if (list.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;

  const load = loadSecondsPerMinute(watches);
  const warn = load > 50
    ? `<div class="card err">⚠ 見張りが多いため、1 分の間に確認しきれません（目安 ${Math.round(load)} 秒／分）。` +
      "間隔の短い見張りを 5 分に戻すか、件数を減らしてください。確認が遅れるだけで止まりはしません。</div>"
    : "";
  list.innerHTML = warn + watches.map((w) => {
    const last = w.last || {};
    const value = !("value" in last) ? "（未確認）" : last.value === null ? "（その場所が見つかりません）" : last.value || "（空欄）";
    let timeWarn = "";
    try { parseRange(w.timeMode === "active" ? w.activeHours : w.timeMode === "quiet" ? w.quietHours : ""); }
    catch (e) { timeWarn = `<div class="err">⚠ ${esc(e.message)}</div>`; }
    return `
    <div class="card ${w.enabled === false ? "off" : ""}" data-id="${w.id}">
      <div class="row">
        <label style="margin:0"><input type="checkbox" data-k="enabled" ${w.enabled === false ? "" : "checked"}> 見張る</label>
        <input type="text" data-k="label" value="${esc(w.label)}" style="flex:1;min-width:240px" title="通知に出る名前">
      </div>
      <div class="row hint"><a href="${esc(w.url)}" target="_blank">${esc(w.url)}</a></div>
      <div class="row">
        <span>通知する条件</span>
        <select data-k="condition">
          <option value="change" ${w.condition === "change" ? "selected" : ""}>少しでも変わったら</option>
          <option value="appear" ${w.condition === "appear" ? "selected" : ""}>次の文字が出たら</option>
          <option value="disappear" ${w.condition === "disappear" ? "selected" : ""}>次の文字が消えたら</option>
        </select>
        <input type="text" data-k="keyword" value="${esc(w.keyword)}" placeholder="例：カートに入れる / 品切れ" ${w.condition === "change" ? "disabled" : ""}>
      </div>
      <div class="row">
        <span>間隔</span>
        <input type="number" data-k="intervalMinutes" min="${MIN_INTERVAL_MINUTES}" value="${esc(intervalOf(w))}" style="width:70px"> 分おき <span class="hint">（最短 1・ふつうは 5）</span>
        <span>時間帯</span>
        <select data-k="timeMode">
          <option value="default" ${(w.timeMode || "default") === "default" ? "selected" : ""}>共通の設定（${(settings.quietHours ?? DEFAULT_QUIET_HOURS) ? esc(settings.quietHours ?? DEFAULT_QUIET_HOURS) + " は休む" : "一日中"}）</option>
          <option value="none" ${w.timeMode === "none" ? "selected" : ""}>一日中</option>
          <option value="active" ${w.timeMode === "active" ? "selected" : ""}>この時間帯だけ確認</option>
          <option value="quiet" ${w.timeMode === "quiet" ? "selected" : ""}>この時間帯は休む</option>
        </select>
        <input type="text" data-k="${w.timeMode === "quiet" ? "quietHours" : "activeHours"}"
          value="${esc(w.timeMode === "quiet" ? w.quietHours : w.activeHours)}" placeholder="例：16-18"
          style="width:90px" ${w.timeMode === "active" || w.timeMode === "quiet" ? "" : "disabled"}>
      </div>
      ${timeWarn}
      <details><summary class="hint">見張る場所（セレクタ）</summary>
        <input type="text" data-k="selector" value="${esc(w.selector)}" class="wide">
      </details>
      <div class="status">
        今の表示：<b>${esc(value)}</b><br>
        最後の確認：${fmtTime(last.checkedAt)}　最後の変化：${fmtTime(last.changedAt)}　（${esc(describeTime(w, settings))}）
        ${last.error ? `<br><span class="err">⚠ 読み取り失敗 ${last.errorCount || 1} 回：${esc(last.error)}</span>` : ""}
      </div>
      <div class="row">
        <button data-act="check">今すぐ確認</button>
        <button data-act="delete" class="danger">削除</button>
      </div>
    </div>`;
  }).join("");
}

$("list").addEventListener("change", async (e) => {
  const card = e.target.closest(".card");
  const k = e.target.dataset.k;
  if (!card || !k) return;
  let v = e.target.type === "checkbox" ? e.target.checked : e.target.value;
  if (k === "intervalMinutes") v = Math.max(Math.round(Number(v)) || DEFAULT_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES);
  if (k === "activeHours" || k === "quietHours") {
    try { parseRange(v); } catch (err) { flash(err.message); return; }
  }
  if (k === "label") v = v.trim() || "（名前なし）";
  await saveWatch(card.dataset.id, { [k]: v });
  e.target.blur();
  flash("保存しました");
  renderList();
});

$("list").addEventListener("click", async (e) => {
  const act = e.target.dataset.act;
  const card = e.target.closest(".card");
  if (!act || !card) return;
  const id = card.dataset.id;
  if (act === "delete") {
    if (!confirm("この見張りを削除しますか？")) return;
    const { watches = [] } = await chrome.storage.local.get("watches");
    await chrome.storage.local.set({ watches: watches.filter((w) => w.id !== id) });
    flash("削除しました");
  } else if (act === "check") {
    flash("確認しています（20 秒ほど）…");
    try {
      const r = await send({ type: "checkNow", id });
      flash(r === "busy" ? "ほかの確認が動いています。少し待ってからもう一度" : "確認しました");
    } catch (err) {
      flash(`エラー：${err.message}`);
    }
  }
});

// ------------------------------------------------------------------ 記録
async function renderLog() {
  const { log = [] } = await chrome.storage.local.get("log");
  $("log").innerHTML = log.length
    ? log.map((l) => `<div>${fmtTime(l.at)}　${esc(l.text)}</div>`).join("")
    : '<span class="hint">まだありません。</span>';
}

// ------------------------------------------------------------------ 確認の履歴
function fmtSec(ms) {
  return new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

async function renderHistory() {
  const { history = [], watches = [] } = await chrome.storage.local.get(["history", "watches"]);
  const sel = $("historyWatch");
  const chosen = sel.value;
  sel.innerHTML = '<option value="">すべての見張り</option>' +
    watches.map((w) => `<option value="${esc(w.id)}" ${w.id === chosen ? "selected" : ""}>${esc(w.label)}</option>`).join("");
  const rows = chosen ? history.filter((h) => h.id === chosen) : history;
  $("historyCount").textContent = `${rows.length} 件`;
  if (!rows.length) {
    $("history").innerHTML = '<span class="hint">まだありません（この版に更新してからの確認が残ります）。</span>';
    return;
  }
  $("history").innerHTML = "<table>" + rows.slice(0, 300).map((h) => {
    const seen = !h.ok ? "—" : !h.found ? "（場所が見つかりません）" : h.text || "（空欄）";
    const cls = !h.ok ? "err" : h.note.startsWith("変化あり") ? "ok" : "";
    return `<tr><td style="white-space:nowrap">${fmtSec(h.at)}</td>` +
      (chosen ? "" : `<td>${esc(h.label)}</td>`) +
      `<td><b>${esc(seen)}</b></td><td class="${cls}">${esc(h.note)}${h.status ? `（HTTP ${h.status}）` : ""}</td></tr>`;
  }).join("") + "</table>" + (rows.length > 300 ? '<p class="hint">新しい 300 件だけ表示しています。</p>' : "");
}

$("historyWatch").addEventListener("change", renderHistory);

chrome.storage.onChanged.addListener((changes) => {
  if (changes.watches || changes.settings) renderList();
  if (changes.log) renderLog();
  if (changes.history || changes.watches) renderHistory();
});

await loadSettings();
await renderList();
await renderLog();
await renderHistory();
