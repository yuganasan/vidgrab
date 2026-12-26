importScripts("compat.js", "background.js");

// Firefox puts the content script into tabs that are already open. Chrome does
// not, so without this they have no pill after an install or an update.
chrome.runtime.onInstalled.addListener(async () => {
  const [{ js }] = chrome.runtime.getManifest().content_scripts;
  for (const tab of await chrome.tabs.query({ url: ["http://*/*", "https://*/*"], discarded: false })) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: js }).catch(() => {});
  }
});
