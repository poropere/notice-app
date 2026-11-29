// 時間帯の判定（日本時間）。monitor.py の active_hours / quiet_hours と同じ書き方。
//   "16-18"    … 16:00〜18:00
//   "1-7:30"   … 1:00〜7:30
//   "22-2"     … 日付をまたいでもよい

// 確認間隔：既定 5 分。急ぎの見張りだけ最短 1 分にできる（利用者の判断・2026-11-29）。
// Mac の monitor.py は最短 5 分のまま。
export const MIN_INTERVAL_MINUTES = 1;
export const DEFAULT_INTERVAL_MINUTES = 5;
// 1 件を読むのに 20 秒ほどかかるため、1 分の間に確認しきれる目安
export const SECONDS_PER_CHECK = 20;

export function intervalOf(watch) {
  const n = Number(watch.intervalMinutes);
  return Math.max(Number.isFinite(n) && n > 0 ? n : DEFAULT_INTERVAL_MINUTES, MIN_INTERVAL_MINUTES);
}

// 有効な見張りの確認に、1 分あたり何秒かかるかの目安
export function loadSecondsPerMinute(watches) {
  return watches.filter((w) => w.enabled !== false)
    .reduce((sum, w) => sum + SECONDS_PER_CHECK / intervalOf(w), 0);
}
export const DEFAULT_QUIET_HOURS = "1-7:30";

export function parseRange(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const m = String(value).match(/^\s*(\d{1,2})(?::(\d{2}))?\s*[-~〜～]\s*(\d{1,2})(?::(\d{2}))?\s*$/);
  if (!m) throw new Error(`時間帯は "16-18" や "1-7:30" のように書いてください: ${value}`);
  const [sh, sm, eh, em] = m.slice(1).map((x) => (x ? Number(x) : 0));
  if (sh > 24 || eh > 24 || sm >= 60 || em >= 60) throw new Error(`時刻が正しくありません: ${value}`);
  return [sh * 60 + sm, eh * 60 + em];
}

// 日本時間の「0 時からの分」（日本にサマータイムはないので UTC+9 で固定）
export function jstMinutes(date = new Date()) {
  return ((date.getUTCHours() + 9) % 24) * 60 + date.getUTCMinutes();
}

// 確認する時間帯：終わりの時刻ちょうども含む
export function inActive(range, minute) {
  const [s, e] = range;
  return s <= e ? s <= minute && minute <= e : minute >= s || minute <= e;
}

// 確認しない時間帯：終わりの時刻からは確認する
export function inQuiet(range, minute) {
  const [s, e] = range;
  return s <= e ? s <= minute && minute < e : minute >= s || minute < e;
}

// この見張りを今確認してよいか
//   timeMode: "default"（設定の夜間停止を使う） / "none"（一日中） /
//             "quiet"（独自の確認しない時間帯） / "active"（この時間帯だけ確認）
export function allowedNow(watch, settings, date = new Date()) {
  const minute = jstMinutes(date);
  try {
    switch (watch.timeMode || "default") {
      case "none":
        return true;
      case "active": {
        const r = parseRange(watch.activeHours);
        return r ? inActive(r, minute) : true;
      }
      case "quiet": {
        const r = parseRange(watch.quietHours);
        return r ? !inQuiet(r, minute) : true;
      }
      default: {
        const r = parseRange(settings.quietHours ?? DEFAULT_QUIET_HOURS);
        return r ? !inQuiet(r, minute) : true;
      }
    }
  } catch {
    return true; // 書き間違いのときは止めずに確認する（設定画面に警告を出す）
  }
}

export function describeTime(watch, settings) {
  switch (watch.timeMode || "default") {
    case "none": return "一日中";
    case "active": return `${watch.activeHours} だけ確認`;
    case "quiet": return `${watch.quietHours} は休む`;
    default: return settings.quietHours ? `${settings.quietHours} は休む（共通設定）` : "一日中（共通設定）";
  }
}
