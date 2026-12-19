// WebClass 課題通知 — runs in WebClass pages the student opens (registered by background.js for the WebClass site only).
// On マイレポート and a course's top page it hands the page to the extension, which reads which reports were submitted.
// It sends no request to WebClass and changes nothing on the page.
(() => {
  if (!/\/course\.php\/[^/?#]+\/(?:my-reports)?$/.test(location.pathname)) return;
  try { chrome.runtime.sendMessage({ type: 'webclass-page', url: location.href, html: document.documentElement.outerHTML }).catch(() => {}); } catch {}
})();
