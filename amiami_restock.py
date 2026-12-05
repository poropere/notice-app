"""あみあみ Yahoo!店の「発売済・在庫品」なのに在庫なしの商品を 1 分ごとに見張り、
在庫が戻ったら ntfy で通知するスクリプト（Mac の launchd から 1 分ごとに起動する）。

考え方:
    あみあみは、再入荷の予定がある商品は売り切れても名前が《発売済・在庫品》のまま、
    予定がない商品は《在庫切れ》に名前を変えているように見える（2026-12 の観察）。
    そこで Yahoo 商品検索 API で「フィギュア本体・新品・名前に 発売済・在庫品・在庫なし」の
    一覧（2026-12-04 時点で約 400 件 = 50 件 × 9 回の問い合わせ）を毎回読み、
    前回あったのに今回消えた商品だけを 1 件ずつ確かめる。
        在庫あり                  → 在庫復活として通知（本店と Yahoo!店の 2 つのボタン付き）
        名前が《在庫切れ》などに変化 → 再入荷の予定がなくなったとみなし通知しない
        見つからない              → 販売終了とみなし通知しない
    どれだったかは mac/logs/amiami-restock-events.jsonl に 1 行ずつ残す（推測が正しいかの検証用）。

使い方:
    python amiami_restock.py            # 1 回確認する（launchd から呼ばれる）
    python amiami_restock.py --dry-run  # 確認して結果を表示するだけ（通知も保存もしない）

設定:
    amiami_restock.yml   通知を絞り込む条件（キーワード・除外語・価格・休む時間帯）
    環境変数 YAHOO_APP_ID / NTFY_TOPIC（mac/config.env から読み込まれる）
"""

from __future__ import annotations

import argparse
import csv
from urllib.parse import quote
import json
import os
import re
import sys
import time
from datetime import datetime
from pathlib import Path

import requests
import yaml

import monitor  # notify と時間帯の判定を使い回す

BASE_DIR = Path(__file__).resolve().parent
CONFIG_FILE = BASE_DIR / "amiami_restock.yml"
STATE_FILE = BASE_DIR / "state-amiami-restock.json"
EVENTS_FILE = BASE_DIR / "mac" / "logs" / "amiami-restock-events.jsonl"
# 相場記録シート（利用者の手元だけ・Git 管理外）。無ければ相場の判定はしない
MARKET_FILE = BASE_DIR / "local" / "market-prices.csv"

ENDPOINT = "https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch"
HEADERS = {"User-Agent": "product-release-notifier/1.0"}  # appid はクエリーで渡す
PAGE_SIZE = 50
MAX_WINDOW = 1000            # Yahoo は start + results が 1,000 まで
MAX_QUERY_CHARS = 990        # Yahoo の検索語は約 1,000 文字まで（2026-12-05 確認：973 文字は通り、1,001 文字は 400）
REQUEST_GAP = 1.2            # 問い合わせの間隔（秒）。公式の目安は 1 クエリー/秒
TIME_BUDGET = 45             # 1 回の実行に使う最大の秒数（次の 1 分に食い込まないように）
MAX_CONFIRM_PER_RUN = 15     # 1 回に確かめる「消えた商品」の数。あふれた分は次回へ持ち越す
MAX_EVENTS_IN_STATE = 200

# 一覧の条件（ここを変えると見張る範囲が変わる）
LIST_PARAMS = {
    "seller_id": "amiami",
    "genre_category_id": 15170,   # ゲーム、おもちゃ > フィギュア > フィギュア本体
    "condition": "new",
    "in_stock": "false",
    "query": "発売済・在庫品",
    "sort": "+price",             # 並びを安定させる（ページの境目で抜け・重複が出にくい）
}
RELEASED_MARK = "発売済・在庫品"


# --------------------------------------------------------------------------
# Yahoo API
# --------------------------------------------------------------------------

class Budget:
    """問い合わせの回数と時間を管理する（間隔も空ける）"""

    def __init__(self) -> None:
        self.start = time.monotonic()
        self.calls = 0
        self._last = 0.0

    def left(self) -> float:
        return TIME_BUDGET - (time.monotonic() - self.start)

    def wait(self) -> None:
        gap = REQUEST_GAP - (time.monotonic() - self._last)
        if gap > 0:
            time.sleep(gap)
        self._last = time.monotonic()
        self.calls += 1


def yahoo(budget: Budget, **params) -> dict:
    app_id = os.environ.get("YAHOO_APP_ID")
    if not app_id:
        raise RuntimeError("環境変数 YAHOO_APP_ID が設定されていません")
    budget.wait()
    resp = requests.get(ENDPOINT, params={"appid": app_id, **params}, headers=HEADERS, timeout=20)
    if resp.status_code == 429:
        raise RuntimeError("Yahoo API の利用制限中です（429）")
    if resp.status_code != 200:
        raise RuntimeError(f"Yahoo API エラー {resp.status_code}: {resp.text[:200]}")
    return resp.json()


def item_of(hit: dict) -> dict:
    code = hit.get("code", "")
    return {
        "code": code,
        "name": hit.get("name", ""),
        "price": hit.get("price"),
        "url": hit.get("url", ""),
        "in_stock": bool(hit.get("inStock")),
    }


def list_query(cfg: dict) -> str:
    """一覧の検索語。除外語を Yahoo 側でも「-語」で外して、一覧を小さくする（問い合わせの回数を減らすため）。
    Yahoo は説明文でも除外するので、api_exclude_skip の語と空白を含む語は使わない（Mac の中の除外は wanted() で今まで通り）。
    優先語（always_keywords）があるときは、Yahoo 側では「除外しない」を表せないので、Yahoo 側の除外をやめる。"""
    if words(cfg.get("always_keywords")):
        return LIST_PARAMS["query"]
    skip = set(words(cfg.get("api_exclude_skip")))
    # 空白・「/」・「[」を含む語は Yahoo では意図通りに効かないので Mac の中だけで除外する
    cands = [w for w in words(cfg.get("exclude_keywords")) if w not in skip and not re.search(r"[\s/\[]", w)]
    query = LIST_PARAMS["query"]
    for w in cands:
        # 別の語を丸ごと含む語（例：「超像可動」は「可動」を含む）は送らなくても同じ商品が外れるので省く（文字数の節約）
        if any(v != w and v.lower() in w.lower() for v in cands):
            continue
        # Yahoo の検索語は約 1,000 文字まで（超えると 400 エラー）。はみ出した語は Mac の中だけで除外する
        if len(query) + len(w) + 2 > MAX_QUERY_CHARS:
            continue
        query += " -" + w
    return query


def fetch_list(budget: Budget, query: str, min_price: int = 0) -> tuple[dict[str, dict], bool]:
    """在庫なしの一覧を全部読む。読み切れたかどうかも返す。
    1,000 件を超える価格帯は半分に分けて読む。"""
    items: dict[str, dict] = {}
    complete = True
    ranges = [(min_price, 9_999_999)]   # api_min_price より安い商品は最初から読まない
    while ranges:
        lo, hi = ranges.pop(0)
        start = 1
        while True:
            if budget.left() < 3:
                return items, False
            j = yahoo(budget, **{**LIST_PARAMS, "query": query}, price_from=lo, price_to=hi,
                      results=PAGE_SIZE, start=start)
            total = j.get("totalResultsAvailable", 0)
            if start == 1 and total > MAX_WINDOW and hi - lo > 1:
                mid = (lo + hi) // 2
                ranges[:0] = [(lo, mid), (mid + 1, hi)]
                break
            for h in j.get("hits") or []:
                it = item_of(h)
                items[it["code"]] = it
            start += PAGE_SIZE
            if start > min(total, MAX_WINDOW):
                if total > MAX_WINDOW:
                    complete = False  # 1 円単位でも 1,000 件を超える（まず起きない）
                break
    return items, complete


def gcode_of(code: str) -> str:
    """amiami_figure-197785 → FIGURE-197785（本店の商品コード）"""
    return code.split("_", 1)[-1].upper()


def plain_name(name: str) -> str:
    return re.sub(r"[《【\[].*?[》】\]]", " ", name).strip()


def lookup(budget: Budget, item: dict) -> dict | None:
    """1 商品の今の状態を調べる。見つからなければ None"""
    for query in (gcode_of(item["code"]), plain_name(item["name"])[:60]):
        if not query or budget.left() < 2:
            continue
        j = yahoo(budget, seller_id="amiami", query=query, results=20)
        for h in j.get("hits") or []:
            if h.get("code") == item["code"]:
                return item_of(h)
    return None


# --------------------------------------------------------------------------
# 設定（通知の絞り込み）
# --------------------------------------------------------------------------

def load_config() -> dict:
    if not CONFIG_FILE.exists():
        return {}
    with CONFIG_FILE.open(encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def words(value) -> list[str]:
    return [w for w in monitor.as_list(value) if w]


def wanted(item: dict, cfg: dict) -> tuple[bool, str]:
    """通知するかどうかと、その理由"""
    name = item["name"]
    # 優先語（例：「美少女」）が入っていれば、除外語に当たっても除外しない
    always = [w for w in words(cfg.get("always_keywords")) if w in name]
    exclude = [w for w in words(cfg.get("exclude_keywords")) if w in name]
    if exclude and not always:
        return False, f"除外語「{exclude[0]}」"
    include = words(cfg.get("keywords"))
    if include and not any(w in name for w in include):
        return False, "キーワードに当てはまらない"
    price = item.get("price") or 0
    if cfg.get("min_price") is not None and price < int(cfg["min_price"]):
        return False, f"{price} 円は下限より安い"
    if cfg.get("max_price") is not None and price > int(cfg["max_price"]):
        return False, f"{price} 円は上限より高い"
    return True, ""


# --------------------------------------------------------------------------
# 状態と記録
# --------------------------------------------------------------------------

def load_state() -> dict:
    if STATE_FILE.exists():
        with STATE_FILE.open(encoding="utf-8") as f:
            return json.load(f)
    return {}


def save_state(state: dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1, sort_keys=True)
    tmp.replace(STATE_FILE)


def record(kind: str, item: dict, note: str, dry_run: bool) -> dict:
    ev = {"at": datetime.now(monitor.JST).strftime("%Y-%m-%d %H:%M:%S"), "kind": kind,
          "code": item["code"], "name": item["name"], "price": item.get("price"), "note": note}
    print(f"  [{kind}] {item['name'][:60]}（{note}）")
    if not dry_run:
        EVENTS_FILE.parent.mkdir(parents=True, exist_ok=True)
        with EVENTS_FILE.open("a", encoding="utf-8") as f:
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    return ev


def load_market() -> dict[str, dict]:
    """相場記録シートを 商品コード（FIGURE-xxxxx）→ 行 の形で読む。手元のファイルを読むだけなので一瞬で終わる"""
    if not MARKET_FILE.exists():
        return {}
    try:
        with MARKET_FILE.open(encoding="utf-8-sig") as f:
            return {r.get("商品コード", ""): r for r in csv.DictReader(f)}
    except Exception as e:  # noqa: BLE001
        print(f"⚠ 相場記録シートを読めませんでした: {e}")
        return {}


def _yen(value) -> int | None:
    s = re.sub(r"[^0-9]", "", str(value or ""))
    return int(s) if s else None


def market_check(item: dict, cfg: dict, market: dict[str, dict]) -> tuple[bool, list[str], str]:
    """相場から見込み利益を出し、(通知するか, 通知文に足す行, 記録用のひとこと) を返す。
    見込み利益 = 相場の中央値 × (1 - 手数料) - 送料 - あみあみの価格"""
    rule = cfg.get("profit") or {}
    fee = float(rule.get("fee_rate", 0.10))
    shipping = int(rule.get("shipping", 750))
    minimum = int(rule.get("min_profit", 3000))
    stale_days = int(rule.get("stale_days", 30))
    row = market.get(gcode_of(item["code"]))
    # シートの「通知」列が「しない」の商品は、手で調べて利益が出ないと分かったもの（利用者の指定）
    if row and (row.get("通知") or "").strip().startswith("しない"):
        return False, [], "シートで「通知しない」に設定済み"
    median = _yen(row.get("相場_中央値")) if row else None
    # 販売中も含めた中央値があれば、低い方を相場にする（値下がり中の商品を通知しないため。利用者の指定・2026-12-05）
    listed = _yen(row.get("販売中込み_中央値")) if row else None
    if median and listed:
        median = min(median, listed)
    price = item.get("price") or 0
    if not median or not price:
        # 相場をまだ調べていない商品は、取りこぼさないよう通知する（本文に未調査と書く）
        return True, ["相場：未調査"], "相場未調査"
    profit = int(median * (1 - fee)) - shipping - price
    day = (row.get("調査日") or "").strip()
    try:
        age = (datetime.now(monitor.JST).date() - datetime.strptime(day[:10], "%Y-%m-%d").date()).days
    except ValueError:
        age = None
    # 書き方は利用者の指定：「相場：金額（○日前に調査）」、stale_days 日以上前なら「・古い」を付ける
    if age is None:
        when = "調査日不明"
    else:
        when = "今日調査" if age == 0 else f"{age} 日前に調査"
        if age >= stale_days:
            when += "・古い"
    lines = [f"相場：{median:,} 円（{when}）",
             f"見込み利益：{profit:+,} 円（手数料 {fee:.0%}・送料 {shipping:,} 円を引いた額）"]
    if profit < minimum:
        return False, lines, f"見込み利益 {profit:,} 円は {minimum:,} 円未満"
    return True, lines, f"見込み利益 {profit:,} 円"


def mercari_url_for(item: dict, market: dict[str, dict]) -> str:
    """相場記録シートにあるメルカリの検索結果ページ（売り切れ・新品・新しい順）。無ければ商品名で作る"""
    row = market.get(gcode_of(item["code"])) or {}
    if row.get("メルカリURL"):
        return row["メルカリURL"]
    return ("https://jp.mercari.com/search?keyword=" + quote(plain_name(item["name"])[:60])
            + "&status=sold_out&sort=created_time&order=desc&item_condition_id=1&price_min=5001")


def send_restock(item: dict, dry_run: bool, extra: list[str] | None = None,
                 mercari_url: str | None = None) -> None:
    gcode = gcode_of(item["code"])
    honten = f"https://www.amiami.jp/top/detail/detail?gcode={gcode}"
    yahoo_url = item.get("url") or f"https://store.shopping.yahoo.co.jp/amiami/{gcode.lower()}.html"
    price = f"{item['price']:,} 円（Yahoo!店）\n" if item.get("price") else ""
    monitor.notify(
        "【在庫復活】あみあみ",
        f"{plain_name(item['name'])}\n{price}"
        + "".join(f"{line}\n" for line in (extra or []))
        + "Yahoo!店で在庫ありになりました。本店も確認してください。",
        click_url=honten,
        # 本店は Safari で開きたい（利用者の指定・2026-12-04）。iPhone（iOS 17 以降）は
        # x-safari-https:// で始まるリンクを、アプリ内ブラウザではなく Safari で開く
        # メルカリの相場は一番下に置く（利用者の指定・2026-12-05）
        actions=[("本店で開く", "x-safari-" + honten), ("Yahoo!店で開く", yahoo_url)]
        + ([("メルカリの相場を見る", mercari_url)] if mercari_url else []),
        tags=["tada"],
        dry_run=dry_run,
    )


# --------------------------------------------------------------------------
# 本体
# --------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="あみあみ 在庫復活の見張り（Yahoo!店）")
    parser.add_argument("--dry-run", action="store_true", help="通知・保存をしない")
    parser.add_argument("--test", action="store_true",
                        help="在庫復活の通知の見本を 1 件送る（ボタンの見え方の確認用）")
    args = parser.parse_args()
    dry = args.dry_run

    if args.test:
        send_restock({"code": "amiami_figure-201812", "price": 39600, "url": "",
                      "name": "【テスト】ToLOVEる-とらぶる-ダークネス 水着シリーズ 「金色の闇」 1/4 完成品フィギュア"},
                     dry_run=False,
                     mercari_url=mercari_url_for({"code": "amiami_figure-201812", "name": "金色の闇 1/4 水着"},
                                                 load_market()))
        return 0

    cfg = load_config()
    quiet = cfg.get("quiet_hours", "1-7:30")   # 書かなければ products.yml と同じ夜間停止
    try:
        resting = monitor.in_quiet_hours({"quiet_hours": quiet})
    except ValueError as e:
        print(f"⚠ quiet_hours: {e}（休まず確認します）")
        resting = False
    if not dry and resting:
        print(f"スキップ（確認しない時間帯 {quiet}）")
        return 0

    state = load_state()
    prev: dict[str, dict] = state.get("items", {})
    pending: list[str] = state.get("pending", [])   # 前回確かめきれなかった「消えた商品」
    budget = Budget()
    query = list_query(cfg)
    api_min = int(cfg.get("api_min_price") or 0)

    try:
        current, complete = fetch_list(budget, query, api_min)
    except Exception as e:  # noqa: BLE001
        print(f"一覧を読めませんでした: {e}")
        return 1
    print(f"在庫なし（発売済・在庫品）: {len(current)} 件 / 問い合わせ {budget.calls} 回"
          + ("" if complete else "（読み切れず）"))

    # 検索語（除外語）や下限価格が変わった回は比べない。一覧から外れた商品を「消えた＝在庫復活かも」と確かめに行かないため
    query = query + (f" [price_from={api_min}]" if api_min else "")   # 状態に残す「一覧の条件」
    changed = bool(prev) and state.get("list_query") != query
    if not prev or changed:
        print("検索条件が変わったため一覧を記録し直します（次回から比べます）" if changed
              else "初回のため一覧を記録するだけです（次回から比べます）")
        if not dry and complete:
            save_state({"items": current, "pending": [], "events": state.get("events", []),
                        "list_query": query,
                        "updated": datetime.now(monitor.JST).isoformat(timespec="seconds")})
        return 0
    if not complete:
        # 途中までしか読めなかった回は比べない（読めなかった分を「消えた」と勘違いしないため）
        print("一覧を読み切れなかったため、今回は比べません")
        return 0

    disappeared = [c for c in prev if c not in current and c not in pending]
    queue = pending + disappeared
    events = state.get("events", [])
    keep: dict[str, dict] = {}      # 確認の結果、まだ見張り続ける商品
    still_pending: list[str] = []

    limited = False   # 利用制限（429）を受けたら、この回はもう問い合わせない
    market: dict[str, dict] | None = None   # 相場記録シート（在庫復活が出たときだけ読む）
    for i, code in enumerate(queue):
        item = prev.get(code)
        if item is None:
            continue
        if limited or i >= MAX_CONFIRM_PER_RUN or budget.left() < 3:
            still_pending.append(code)
            continue
        try:
            now_item = lookup(budget, item)
        except Exception as e:  # noqa: BLE001
            print(f"  {item['name'][:40]}: 確認できませんでした（{e}）。次回もう一度")
            still_pending.append(code)
            limited = "429" in str(e)
            continue

        if now_item is None:
            events.append(record("販売終了?", item, "Yahoo!店で見つからない", dry))
        elif now_item["in_stock"]:
            ok, why = wanted(now_item, cfg)
            extra: list[str] = []
            if ok:
                if market is None:
                    market = load_market()
                ok, extra, why = market_check(now_item, cfg, market)
            if ok:
                events.append(record("在庫復活", now_item, f"通知しました（{why}）", dry))
                try:
                    send_restock(now_item, dry, extra, mercari_url_for(now_item, market or {}))
                except Exception as e:  # noqa: BLE001
                    print(f"  通知の送信に失敗しました: {e}")
            else:
                events.append(record("在庫復活", now_item, f"通知しない（{why}）", dry))
        elif RELEASED_MARK not in now_item["name"]:
            mark = (re.findall(r"《([^》]+)》", now_item["name"]) or ["名前が変化"])[-1]
            events.append(record("見張り終了", now_item, f"名前が《{mark}》に変わった", dry))
        else:
            # まだ在庫なしで名前もそのまま（検索の一時的な揺れ）。見張りを続ける
            keep[code] = now_item

    if disappeared:
        print(f"一覧から消えた商品: {len(disappeared)} 件（持ち越し {len(still_pending)} 件）")

    if not dry:
        items = dict(current)
        items.update(keep)
        for code in still_pending:           # 確かめきれなかった分も覚えておく
            if code in prev:
                items[code] = prev[code]
        save_state({"items": items, "pending": still_pending,
                    "events": events[-MAX_EVENTS_IN_STATE:], "list_query": query,
                    "updated": datetime.now(monitor.JST).isoformat(timespec="seconds")})
    return 0


if __name__ == "__main__":
    sys.exit(main())
