const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'meetbridge-'));

const handlers = {};
const windows = [];
const ipc = {};
let menu;
let themeUpdated;
const nativeTheme = { themeSource: 'system', on: (_name, listener) => (themeUpdated = listener) };
const prompts = [];
const dialog = { showMessageBox: async (_window, options) => (prompts.push(options), { response: 0 }) };
const Menu = { buildFromTemplate: (template) => template, setApplicationMenu: (value) => (menu = value) };
class WebContents {
  url = '';
  on() {}
  focus() {}
  send() {}
  isLoadingMainFrame() {
    return false;
  }
  async executeJavaScript() {
    return this.inCall === true;
  }
  close() {
    this.closed = true;
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return 'Page';
  }
  loadURL(url) {
    this.url = url;
  }
  loadFile(file) {
    this.url = require('node:url').pathToFileURL(file).href;
  }
}
const views = [];
let tick;
global.setInterval = (callback) => (tick = callback);
global.clearInterval = () => (tick = null);
class WebContentsView {
  webContents = new WebContents();
  constructor() {
    views.push(this);
  }
  setBounds(bounds) {
    this.bounds = bounds;
  }
  setBorderRadius() {}
  setVisible(visible) {
    this.visible = visible;
  }
}
class BrowserWindow {
  webContents = new WebContents();
  contentView = { addChildView() {} };
  listeners = {};
  constructor() {
    windows.push(this);
  }
  on(name, listener) {
    this.listeners[name] = listener;
  }
  show() {}
  isFullScreen() {
    return false;
  }
  focus() {}
  setBackgroundColor() {}
  setTitle(title) {
    this.title = title;
  }
  getContentBounds() {
    return { width: 1000, height: 800 };
  }
  loadURL(url) {
    this.url = url;
  }
  loadFile(file) {
    this.webContents.loadFile(file);
  }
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
  getPath: () => userData,
  setAsDefaultProtocolClient() {},
  requestSingleInstanceLock: () => true,
};
const load = Module._load;
Module._load = function (name, ...rest) {
  return name === 'electron'
    ? {
        app,
        BrowserWindow,
        WebContentsView,
        nativeTheme,
        Menu,
        dialog,
        ipcMain: { handle: (name, handler) => (ipc[name] = handler) },
      }
    : load.call(this, name, ...rest);
};
const { appearanceMenu } = require('../src/main.js');

test('the app starts on the home screen', () => {
  handlers.activate();
  assert.strictEqual(views[0].visible, false);
});

test('other sites never replace the meeting window; popups are guarded', () => {
  const open = (url) => handlers['open-url']({ preventDefault() {} }, url);
  open('https://meet.google.com/abc-defg-hij');
  open('https://example.com/login');
  assert.strictEqual(views[0].webContents.url, 'https://meet.google.com/abc-defg-hij');
  assert.strictEqual(windows[1].url, 'https://example.com/login');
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
    contents.getTitle = () => 'Page';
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

test('the sidebar switches screens and the call survives', async () => {
  const [meet] = views;
  const shell = windows[0].webContents;
  const homeEvent = { sender: { isDestroyed: () => false, getURL: () => shell.url } };
  const open = (url) => handlers['open-url']({ preventDefault() {} }, url);

  ipc['set-view']({ sender: shell }, 'deck');
  assert.strictEqual(meet.visible, false);
  ipc['set-view']({ sender: meet.webContents }, 'meet');
  assert.strictEqual(meet.visible, false, 'only the shell can switch screens');

  // The Meet homepage must not replace a meeting that is in progress.
  assert.strictEqual(ipc['open-meeting'](homeEvent, 'https://meet.google.com/').ok, true);
  assert.strictEqual(meet.webContents.url, 'https://meet.google.com/abc-defg-hij');
  assert.strictEqual(meet.visible, true);
  windows[0].listeners.resize();
  assert.deepStrictEqual(meet.bounds, { x: 92, y: 8, width: 900, height: 784 });

  meet.webContents.inCall = true;
  await tick();
  open('https://meet.google.com/zzz-zzzz-zzz');
  assert.strictEqual(prompts.length, 1);
  await new Promise(setImmediate);
  assert.strictEqual(meet.webContents.url, 'https://meet.google.com/abc-defg-hij', 'Stay in Call keeps the call');

  ipc['set-view']({ sender: shell }, 'home');
  assert.strictEqual(meet.visible, false);

  windows[0].listeners.closed();
  assert.strictEqual(meet.webContents.closed, true);
  assert.strictEqual(tick, null);
});

test('the Appearance menu sets and saves the theme', () => {
  appearanceMenu()
    .submenu.find((item) => item.label === 'Dark')
    .click();
  assert.strictEqual(nativeTheme.themeSource, 'dark');
  assert.strictEqual(fs.readFileSync(path.join(userData, 'theme'), 'utf8'), 'dark');
});

test('a theme change darkens or restores the Meet page', async () => {
  handlers.activate();
  const sent = [];
  views.at(-1).webContents.debugger = {
    isAttached: () => true,
    sendCommand: async (name, params) => sent.push([name, params.enabled]),
  };
  nativeTheme.shouldUseDarkColors = true;
  themeUpdated();
  nativeTheme.shouldUseDarkColors = false;
  themeUpdated();
  assert.deepStrictEqual(sent, [
    ['Emulation.setAutoDarkModeOverride', true],
    ['Emulation.setAutoDarkModeOverride', false],
  ]);
});
