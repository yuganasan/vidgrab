/* VidGrab - makes Chrome look like Firefox to the shared code
 *
 * The rest of the extension is written against Firefox's browser.* API. The
 * differences that matter: a Chrome message listener cannot answer with a
 * promise, and the toolbar button is called "action".
 */

(() => {
  const listeners = new Map();   // our listener -> the one Chrome was given

  const onMessage = {
    addListener(fn) {
      const wrapped = (msg, sender, reply) => {
        const answer = fn(msg, sender);
        if (!answer || typeof answer.then !== "function") return undefined;
        answer.then(reply, () => reply());
        return true;   // the reply comes later
      };
      listeners.set(fn, wrapped);
      chrome.runtime.onMessage.addListener(wrapped);
    },
    removeListener(fn) {
      chrome.runtime.onMessage.removeListener(listeners.get(fn));
      listeners.delete(fn);
    },
  };

  const browser = {
    runtime: {
      id: chrome.runtime.id,
      onMessage,
      onInstalled: chrome.runtime.onInstalled,
      get lastError() { return chrome.runtime.lastError; },
      connectNative: (name) => chrome.runtime.connectNative(name),
      onUpdateAvailable: chrome.runtime.onUpdateAvailable,
      getManifest: () => chrome.runtime.getManifest(),
      reload: () => chrome.runtime.reload(),
      getURL: (path) => chrome.runtime.getURL(path),
      // async, so that a page left over from before an extension update gets a
      // rejected promise instead of an exception
      sendMessage: async (msg) => chrome.runtime.sendMessage(msg),
    },
    browserAction: chrome.action,
    cookies: chrome.cookies,
    notifications: chrome.notifications,
    storage: chrome.storage,
    tabs: chrome.tabs,
    webRequest: chrome.webRequest,
    windows: chrome.windows,
  };
  Object.defineProperty(globalThis, "browser", { value: browser, configurable: true });
})();
