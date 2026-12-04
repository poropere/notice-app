const msg = document.getElementById("msg");

const { watches = [], settings = {} } = await chrome.storage.local.get(["watches", "settings"]);
const active = watches.filter((w) => w.enabled !== false).length;
document.getElementById("summary").textContent =
  `見張り中 ${active} 件` + ((settings.topic && settings.ntfyEnabled !== false) || (settings.pushoverUser && settings.pushoverToken) ? "" : "（通知先が未設定です）");

document.getElementById("pick").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:/.test(tab.url || "")) {
    msg.textContent = "普通の Web ページ（http/https）を開いてから押してください。";
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["picker.js"] });
    window.close();
  } catch (e) {
    msg.textContent = `このページでは選べません（${e.message}）`;
  }
});

document.getElementById("options").addEventListener("click", () => chrome.runtime.openOptionsPage());
