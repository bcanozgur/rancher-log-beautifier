/* Rancher Log Beautifier — izole dünya köprüsü.
 * content.js sayfa dünyasında (MAIN) çalışır ve chrome.* API'lerine erişemez;
 * ayarları chrome.storage ile bu script üzerinden okuyup yazar. */
(() => {
  const html = document.documentElement;
  const send = s => {
    const json = JSON.stringify(s || {});
    html.setAttribute('data-rlb-settings', json);
    document.dispatchEvent(new CustomEvent('rlb:settings', { detail: json }));
  };
  chrome.storage.local.get('rlbSettings', r => send(r && r.rlbSettings));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.rlbSettings) send(changes.rlbSettings.newValue);
  });
  document.addEventListener('rlb:save', e => {
    if (typeof e.detail !== 'string') return;
    try { chrome.storage.local.set({ rlbSettings: JSON.parse(e.detail) }); } catch { /* extension reloaded */ }
  });
})();
