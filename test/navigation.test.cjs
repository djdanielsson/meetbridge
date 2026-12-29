const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const handlers = {};
const windows = [];
class BrowserWindow {
  constructor() {
    windows.push(this);
  }
  on() {}
  show() {}
  focus() {}
  setTitle(title) {
    this.title = title;
  }
  loadURL(url) {
    this.url = url;
  }
  loadFile() {}
  isDestroyed() {
    return false;
  }
  static fromWebContents(contents) {
    return contents.window;
  }
}
const app = {
  on: (name, handler) => (handlers[name] = handler),
  whenReady: () => new Promise(() => {}),
  isReady: () => true,
  setAsDefaultProtocolClient() {},
  requestSingleInstanceLock: () => true,
};
const load = Module._load;
Module._load = function (name, ...rest) {
  return name === 'electron' ? { app, BrowserWindow, ipcMain: { handle() {} } } : load.call(this, name, ...rest);
};
require('../src/main.js');

test('other sites never replace the meeting window; popups are guarded', () => {
  const open = (url) => handlers['open-url']({ preventDefault() {} }, url);
  open('https://meet.google.com/abc-defg-hij');
  open('https://example.com/login');
  assert.deepStrictEqual(
    windows.map((window) => window.url),
    ['https://meet.google.com/abc-defg-hij', 'https://example.com/login'],
  );
  // The title is only set from a committed page, never from a pending URL.
  assert.strictEqual(windows[1].title, undefined);

  const contents = {
    on: (name, handler) => (contents[name] = handler),
    setWindowOpenHandler: (h) => (contents.open = h),
  };
  handlers['web-contents-created']({}, contents);
  assert.strictEqual(contents.open({ url: 'https://evil.example/' }).action, 'deny');
  const popup = contents.open({ url: 'https://accounts.google.com/' });
  assert.strictEqual(popup.action, 'allow');
  assert.strictEqual(popup.overrideBrowserWindowOptions.frame, true);

  contents.window = new BrowserWindow();
  for (const [url, title] of [
    ['https://example.com/a', 'https://example.com'],
    ['about:blank', 'Untrusted page'],
  ]) {
    contents['did-navigate']({ preventDefault() {} }, url);
    contents.getURL = () => 'https://pending.example/';
    contents['page-title-updated']({ preventDefault() {} });
    assert.strictEqual(contents.window.title, title, url);
  }
  for (const [url, blocked] of [
    ['file:///tmp/x.html', true],
    ['https://example.com/', false],
  ]) {
    let prevented = false;
    contents['will-navigate']({ preventDefault: () => (prevented = true) }, url);
    assert.strictEqual(prevented, blocked, url);
  }
});
