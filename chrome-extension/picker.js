// 見張る場所をクリックで選ぶ（ポップアップの「このページで場所を選ぶ」から差し込まれる）
(() => {
  if (window.__noticePickerActive) return;
  window.__noticePickerActive = true;

  const box = document.createElement("div");
  box.style.cssText =
    "position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #e8590c;" +
    "background:rgba(232,89,12,.12);border-radius:3px;transition:all .05s;display:none";
  const bar = document.createElement("div");
  bar.style.cssText =
    "position:fixed;z-index:2147483647;top:8px;left:50%;transform:translateX(-50%);" +
    "background:#212529;color:#fff;font:14px/1.5 -apple-system,sans-serif;padding:8px 14px;" +
    "border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.3);pointer-events:none";
  bar.textContent = "見張りたい場所をクリックしてください（Esc で中止）";
  document.documentElement.append(box, bar);

  let current = null;

  function onMove(e) {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === box || el === bar) return;
    current = el;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, {
      display: "block", top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px`,
    });
    const text = (el.innerText || "").replace(/\s+/g, " ").trim();
    bar.textContent = `「${text.slice(0, 40) || "（文字なし）"}」 をクリックで選択（Esc で中止）`;
  }

  function cleanup() {
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
    box.remove();
    bar.remove();
    window.__noticePickerActive = false;
  }

  function onKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      cleanup();
    }
  }

  // 同じ形のページで同じ場所を指せる書き方（CSS セレクタ）を作る
  function cssPath(el) {
    const uniqueId = (node) =>
      node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1;
    if (uniqueId(el)) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (uniqueId(node)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  async function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const el = current || e.target;
    cleanup();
    const selector = cssPath(el);
    const text = (el.innerText || el.value || el.getAttribute("aria-label") || "")
      .replace(/\s+/g, " ").trim().slice(0, 300);
    if (document.querySelector(selector) !== el) {
      alert("この場所はうまく指定できませんでした。少し外側（枠全体など）を選び直してください。");
      return;
    }
    const label = prompt(
      `この場所を見張ります。\n今の表示：「${text.slice(0, 80) || "（文字なし）"}」\n\n` +
        "通知に出す名前を入力してください（例：あみあみ ○○ カートボタン）",
      document.title.slice(0, 40),
    );
    if (label === null) return; // キャンセル
    const res = await chrome.runtime.sendMessage({
      type: "addWatch", url: location.href, selector, text, label, title: document.title,
    });
    if (res && res.ok) {
      alert("見張りを追加しました。\n確認の間隔や通知の条件は、拡張の「設定と一覧」で変えられます。");
    } else {
      alert(`追加できませんでした：${res ? res.error : "拡張と通信できません"}`);
    }
  }

  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
})();
