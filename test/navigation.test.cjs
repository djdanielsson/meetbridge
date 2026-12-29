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
  static fromWebContents() {
    return null;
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
  assert.strictEqual(windows[1].title, 'https://example.com');

  const contents = {
    on: (name, handler) => (contents[name] = handler),
    setWindowOpenHandler: (h) => (contents.open = h),
  };
  handlers['web-contents-created']({}, contents);
  assert.strictEqual(contents.open({ url: 'https://evil.example/' }).action, 'deny');
  assert.strictEqual(contents.open({ url: 'https://accounts.google.com/' }).action, 'allow');
  for (const [url, blocked] of [
    ['file:///tmp/x.html', true],
    ['https://example.com/', false],
  ]) {
    let prevented = false;
    contents['will-navigate']({ preventDefault: () => (prevented = true) }, url);
    assert.strictEqual(prevented, blocked, url);
  }
});
