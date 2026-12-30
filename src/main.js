const {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  session,
  systemPreferences,
  WebContentsView,
  nativeTheme,
} = require('electron');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_SCHEME = 'meetbridge';
const MEET_HOST = 'meet.google.com';
const APP_HOME_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;
const RAIL_WIDTH = 92;
const PANEL_GAP = 8;
const VIEWS = [
  { id: 'home', label: 'Home' },
  { id: 'meet', label: 'Google Meet' },
  { id: 'deck', label: 'Stream Deck' },
];
// Makes the top of Google's page move the window, then gives its controls their clicks back.
// The .screen background from styles.css, laid over Meet. Multiply keeps Meet text readable. Off during a call and in dark mode.
const MEET_TINT_CSS = `
  @media (prefers-color-scheme: light) {
    html:not([data-meetbridge-call]) body::after {
      content: '';
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      pointer-events: none;
      mix-blend-mode: multiply;
      background: radial-gradient(ellipse at 82% 7%, rgba(171, 204, 255, 0.36), transparent 544px), #f4f7fb;
    }
  }
`;
const MEET_DRAG_CSS = `
  html::before {
    content: "" !important; position: fixed !important;
    inset: 0 0 auto !important; height: 28px !important;
    pointer-events: none !important; app-region: drag !important;
  }
  button, a, input, textarea, select, [contenteditable=true],
  [role=button], [role=link], [role=tab], [role=menu], [role=listbox],
  [role=dialog], [role=tooltip], [tabindex="0"] {
    app-region: no-drag !important;
  }`;
// The body background in styles.css, shown before the shell paints.
const windowColor = () => (nativeTheme.shouldUseDarkColors ? '#1f2229' : '#e4eaf4');
const APP_HOME_MEDIA_ORIGIN = 'meetbridge://device-check';
const MEDIA_DECISIONS = new Map();
const REMEMBERED_MEET_APPROVALS = new Map();
const STREAM_DECK_PORT = 43187;
const STREAM_DECK_ACTIONS = [
  { id: 'microphone', label: 'Toggle microphone' },
  { id: 'camera', label: 'Toggle camera' },
  { id: 'hand', label: 'Raise or lower hand' },
  { id: 'reaction-thumbs-up', label: 'Send 👍 reaction' },
  { id: 'notes', label: 'Start Meet notes' },
  { id: 'leave', label: 'Leave meeting' },
  { id: 'record', label: 'Record / stop recording' },
];

let mainWindow = null;
let meetView = null;
let activeView = 'home';
let inCall = false;
let htmlFullScreen = false;
let dragCSSKey = null;
const committedURLs = new WeakMap();
let linkWindow = null;
let pendingURL = null;
let pendingStreamDeckAction = null;
let streamDeckServer = null;
let streamDeckSecret = null;
let streamDeckServerError = null;

function isMeetURL(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === MEET_HOST &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === '443')
    );
  } catch {
    return false;
  }
}

function normalizeMeetURL(value) {
  const input = String(value || '').trim();
  const candidate = input.includes('://') ? input : `https://${input}`;
  return isMeetURL(candidate) ? new URL(candidate).href : null;
}

function isWebURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isStreamDeckControlURL(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port === String(STREAM_DECK_PORT) &&
      url.pathname.startsWith('/v1/control/')
    );
  } catch {
    return false;
  }
}

function streamDeckActionFromURL(value) {
  if (!isStreamDeckControlURL(value)) return null;
  try {
    const url = new URL(value);
    if (!constantTimeKeyMatches(url.searchParams.get('key'))) return null;
    const actionId = /^\/v1\/control\/([a-z-]+)$/.exec(url.pathname)?.[1];
    return STREAM_DECK_ACTIONS.find((action) => action.id === actionId)?.id || null;
  } catch {
    return null;
  }
}

const onMeetPage = () => isMeetURL(meetView?.webContents.getURL());

function dispatchStreamDeckAction(action) {
  if (!action) return;
  if (!app.isReady()) {
    pendingStreamDeckAction = action;
    return;
  }
  if (!onMeetPage()) return;
  controlMeet(action).catch((error) => console.error('Could not run Stream Deck control:', error));
}

function parseAppURL(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== `${APP_SCHEME}:` || url.hostname !== 'open') return null;
    const meetingURL = url.searchParams.get('url');
    return isMeetURL(meetingURL) ? meetingURL : null;
  } catch {
    return null;
  }
}

function launchTargetFromArguments(args) {
  for (const arg of args) {
    if (isStreamDeckControlURL(arg)) {
      dispatchStreamDeckAction(streamDeckActionFromURL(arg));
      continue;
    }
    const appURL = parseAppURL(arg);
    if (appURL) return appURL;
    if (isMeetURL(arg) || isWebURL(arg)) return arg;
  }
  return null;
}

function getOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}

function isMeetOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === MEET_HOST;
  } catch {
    return false;
  }
}

function isAppHome(webContents) {
  return Boolean(webContents && !webContents.isDestroyed() && webContents.getURL() === APP_HOME_URL);
}

function mediaPermissionKey(origin, mediaType) {
  return `${origin}:${mediaType}`;
}

function mediaApprovalsPath() {
  return path.join(app.getPath('userData'), 'media-approvals.json');
}

function loadRememberedMeetApprovals() {
  try {
    const saved = JSON.parse(fs.readFileSync(mediaApprovalsPath(), 'utf8'));
    if (saved.version !== 1 || !saved.meet) return;

    for (const [savedOrigin, savedTypes] of Object.entries(saved.meet)) {
      const origin = getOrigin(savedOrigin);
      if (!isMeetOrigin(origin) || !Array.isArray(savedTypes)) continue;
      const types = new Set(savedTypes.filter((type) => type === 'audio' || type === 'video'));
      if (types.size === 0) continue;

      REMEMBERED_MEET_APPROVALS.set(origin, types);
      for (const type of types) MEDIA_DECISIONS.set(mediaPermissionKey(origin, type), true);
    }
  } catch {
    // No saved approval yet, or an unreadable preferences file; the normal prompt remains available.
  }
}

function saveRememberedMeetApproval(origin, mediaTypes) {
  if (!isMeetOrigin(origin)) return false;

  const normalizedOrigin = getOrigin(origin);
  const types = REMEMBERED_MEET_APPROVALS.get(normalizedOrigin) || new Set();
  for (const type of mediaTypes) types.add(type);
  REMEMBERED_MEET_APPROVALS.set(normalizedOrigin, types);

  const saved = {
    version: 1,
    meet: Object.fromEntries(
      [...REMEMBERED_MEET_APPROVALS].map(([meetOrigin, approvedTypes]) => [meetOrigin, [...approvedTypes]]),
    ),
  };
  const filePath = mediaApprovalsPath();
  const temporaryPath = `${filePath}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(saved, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(temporaryPath, 0o600);
    fs.renameSync(temporaryPath, filePath);
    return true;
  } catch (error) {
    console.error('Could not save MeetBridge media approval:', error);
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {}
    return false;
  }
}

function forgetRememberedMeetApprovals() {
  for (const origin of REMEMBERED_MEET_APPROVALS.keys()) {
    MEDIA_DECISIONS.delete(mediaPermissionKey(origin, 'audio'));
    MEDIA_DECISIONS.delete(mediaPermissionKey(origin, 'video'));
  }
  REMEMBERED_MEET_APPROVALS.clear();
  try {
    fs.rmSync(mediaApprovalsPath(), { force: true });
  } catch (error) {
    console.error('Could not remove saved MeetBridge media approval:', error);
    return false;
  }
  return true;
}

// The View menu roles act on the window's own page, which is only the shell in the main window.
function pageItem(label, accelerator, run) {
  const click = (_item, window) => {
    const onMeet = window && window === mainWindow && activeView === 'meet';
    const contents = onMeet ? meetView.webContents : window?.webContents;
    if (contents) run(contents);
  };
  return { label, accelerator, click };
}

// Zoom would move the shell's sidebar away from the bounds of the Meet view.
function zoomItem(label, accelerator, level) {
  return pageItem(label, accelerator, (contents) => {
    if (contents !== mainWindow?.webContents) contents.setZoomLevel(level(contents.getZoomLevel()));
  });
}

function themePath() {
  return path.join(app.getPath('userData'), 'theme');
}

function loadTheme() {
  try {
    const saved = fs.readFileSync(themePath(), 'utf8');
    if (['light', 'dark'].includes(saved)) nativeTheme.themeSource = saved;
  } catch {
    // No saved choice: follow the system.
  }
}

function setTheme(theme) {
  nativeTheme.themeSource = theme;
  try {
    fs.writeFileSync(themePath(), theme);
  } catch (error) {
    console.error('Could not save the theme:', error.message);
  }
}

function appearanceMenu() {
  const submenu = ['light', 'dark', 'system'].map((theme) => ({
    label: theme[0].toUpperCase() + theme.slice(1),
    type: 'radio',
    checked: nativeTheme.themeSource === theme,
    click: () => setTheme(theme),
  }));
  return { label: 'Appearance', submenu };
}

function setApplicationMenu() {
  const viewMenu = [
    ...VIEWS.map(({ id, label }, index) => ({
      label,
      accelerator: `CmdOrCtrl+${index + 1}`,
      click: () => {
        createWindow();
        setView(id);
      },
    })),
    { type: 'separator' },
    appearanceMenu(),
    { type: 'separator' },
    pageItem('Reload', 'CmdOrCtrl+R', (contents) => contents.reload()),
    pageItem('Force Reload', 'Shift+CmdOrCtrl+R', (contents) => contents.reloadIgnoringCache()),
    pageItem('Toggle Developer Tools', 'Alt+CmdOrCtrl+I', (contents) => contents.toggleDevTools()),
    { type: 'separator' },
    zoomItem('Actual Size', 'CmdOrCtrl+0', () => 0),
    zoomItem('Zoom In', 'CmdOrCtrl+Plus', (level) => level + 0.5),
    zoomItem('Zoom Out', 'CmdOrCtrl+-', (level) => level - 0.5),
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ];
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'fileMenu' },
      { role: 'editMenu' },
      { label: 'View', submenu: viewMenu },
      { role: 'windowMenu' },
    ]),
  );
}

function streamDeckSecretPath() {
  return path.join(app.getPath('userData'), 'stream-deck-key');
}

function loadStreamDeckSecret() {
  const secretPath = streamDeckSecretPath();
  try {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(existing)) {
      streamDeckSecret = existing;
      return;
    }
  } catch {
    // Generate a key on first launch.
  }

  streamDeckSecret = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  fs.writeFileSync(secretPath, `${streamDeckSecret}\n`, { mode: 0o600 });
  fs.chmodSync(secretPath, 0o600);
}

function streamDeckControlURLs() {
  if (!streamDeckServer || !streamDeckServer.listening || !streamDeckSecret) return [];
  return STREAM_DECK_ACTIONS.map((action) => ({
    ...action,
    url: `http://127.0.0.1:${STREAM_DECK_PORT}/v1/control/${action.id}?key=${streamDeckSecret}`,
  }));
}

// This function is serialized and executed in Meet's renderer context.
/* global document */
function runMeetBridgeControl(controlName) {
  const labelOf = (element) =>
    (
      (element.getAttribute('aria-label') || '') +
      ' ' +
      (element.getAttribute('title') || '') +
      ' ' +
      (element.innerText || element.textContent || '')
    )
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  const controls = () =>
    Array.from(
      document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="gridcell"]'),
    ).filter((element) => element.getClientRects().length > 0);
  const patterns = {
    microphone:
      /(?:turn off|turn on|mute|unmute).{0,24}(?:microphone|mic)|(?:microphone|mic).{0,24}(?:turn off|turn on|mute|unmute)/,
    camera:
      /(?:turn off|turn on|stop|start).{0,24}(?:camera|video)|(?:camera|video).{0,24}(?:turn off|turn on|stop|start)/,
    hand: /(?:raise|lower)(?: your)? hand/,
    leave: /\b(?:leave|end)(?: the)? (?:call|meeting)\b/,
    notes: /take notes|start taking notes|notes with gemini|meeting notes/,
    reaction: /send a reaction|reactions?/,
    recordStart: /start recording|record meeting/,
    recordStop: /stop recording/,
    meetingTools: /meeting tools/,
    moreOptions: /more options/,
  };
  const findControl = (pattern) => controls().find((element) => pattern.test(labelOf(element)));
  const waitForControl = async (pattern, timeout = 1800) => {
    const deadline = Date.now() + timeout;
    let element = findControl(pattern);
    while (!element && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      element = findControl(pattern);
    }
    return element;
  };
  const click = (element) => {
    if (!element || element.disabled || element.getAttribute('aria-disabled') === 'true') return false;
    element.click();
    return true;
  };

  // A meeting URL is not enough: the pre-join screen has one too.
  // shortcut: English labels only, like the other controls; match by Meet language if needed.
  if (controlName === 'in-call') return Boolean(findControl(patterns.leave));

  if (controlName === 'reaction-thumbs-up') {
    return (async () => {
      const picker = findControl(patterns.reaction);
      if (!click(picker)) return { ok: false, message: 'Meet does not show its reactions control right now.' };
      const thumbsUp = await waitForControl(/thumbs? up|like|👍|1f44d/i);
      if (!click(thumbsUp)) {
        return { ok: false, message: 'Meet opened reactions, but a thumbs-up option was not found.' };
      }
      return { ok: true, message: 'Sent a thumbs-up reaction.' };
    })();
  }

  if (controlName === 'notes') {
    return (async () => {
      let notesButton = findControl(patterns.notes);
      if (!notesButton) {
        const moreButton = findControl(patterns.moreOptions);
        if (click(moreButton)) notesButton = await waitForControl(patterns.notes, 1000);
      }
      if (!click(notesButton)) {
        return {
          ok: false,
          message: 'Meet did not expose its notes control. Notes may not be available for this account or meeting.',
        };
      }
      return { ok: true, message: 'Meet opened its notes flow. Review and confirm it in the meeting.' };
    })();
  }

  if (controlName === 'record') {
    return (async () => {
      const stopButton = findControl(patterns.recordStop);
      if (click(stopButton)) return { ok: true, message: 'MeetBridge selected Stop recording.' };

      let startButton = findControl(patterns.recordStart);
      if (!startButton) {
        const toolsButton = findControl(patterns.meetingTools);
        if (click(toolsButton)) {
          const recordingItem = await waitForControl(/\brecording\b(?!.*meeting tools)/);
          if (click(recordingItem)) {
            const stopAfterMenu = await waitForControl(patterns.recordStop, 300);
            if (click(stopAfterMenu)) return { ok: true, message: 'MeetBridge selected Stop recording.' };
            startButton = await waitForControl(patterns.recordStart);
          }
        }
      }

      if (!startButton) {
        const moreButton = findControl(patterns.moreOptions);
        if (click(moreButton)) {
          const recordItem = await waitForControl(/record meeting|\brecording\b/);
          if (click(recordItem)) {
            const stopAfterMenu = await waitForControl(patterns.recordStop, 300);
            if (click(stopAfterMenu)) return { ok: true, message: 'MeetBridge selected Stop recording.' };
            startButton = await waitForControl(patterns.recordStart);
          }
        }
      }

      if (!click(startButton)) {
        return {
          ok: false,
          message: 'Could not find Meet’s recording control. Check that recording is available for this meeting.',
        };
      }
      return { ok: true, message: 'Meet opened the recording confirmation. Review and confirm it in the meeting.' };
    })();
  }

  const pattern = controlName === 'leave' ? patterns.leave : patterns[controlName];
  const element = pattern && findControl(pattern);
  if (!click(element)) {
    const label = controlName === 'notes' ? 'Meet notes control' : controlName + ' control';
    return { ok: false, message: 'Could not find the ' + label + '.' };
  }
  return { ok: true, message: 'MeetBridge sent the ' + controlName + ' action.' };
}

async function controlMeet(action) {
  if (!onMeetPage()) {
    return { ok: false, message: 'Open a Google Meet in MeetBridge first.' };
  }

  if (action === 'hand') {
    mainWindow.show();
    mainWindow.focus();
    setView('meet');
    const keyEvent = { keyCode: 'H', modifiers: ['control', 'meta'] };
    try {
      meetView.webContents.sendInputEvent({ ...keyEvent, type: 'keyDown' });
      await new Promise((resolve) => setTimeout(resolve, 40));
      meetView.webContents.sendInputEvent({ ...keyEvent, type: 'keyUp' });
      return { ok: true, message: 'Sent Meet’s raise/lower hand shortcut.' };
    } catch (error) {
      console.error('Could not send the Google Meet hand shortcut:', error);
      const result = { ok: false, message: 'MeetBridge could not send the hand shortcut.' };
      await showMeetControlFeedback(result.message);
      return result;
    }
  }

  if (action === 'record') {
    mainWindow.show();
    mainWindow.focus();
    setView('meet');
  }

  const code = `(${runMeetBridgeControl.toString()})(${JSON.stringify(action)})`;

  try {
    const result = await meetView.webContents.executeJavaScript(code, true);
    if (!result?.ok) await showMeetControlFeedback(result?.message || 'MeetBridge could not find that control.');
    return result;
  } catch (error) {
    console.error('Could not send Stream Deck control to Google Meet:', error);
    const result = { ok: false, message: 'MeetBridge could not reach the meeting controls.' };
    await showMeetControlFeedback(result.message);
    return result;
  }
}

async function showMeetControlFeedback(message) {
  if (!onMeetPage()) return;
  const code = `(() => {
    const id = 'meetbridge-streamdeck-feedback';
    let toast = document.getElementById(id);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = id;
      Object.assign(toast.style, {
        position: 'fixed',
        top: '16px',
        right: '16px',
        zIndex: '2147483647',
        maxWidth: '360px',
        padding: '12px 16px',
        borderRadius: '10px',
        background: '#202124',
        color: '#fff',
        boxShadow: '0 4px 18px rgba(0,0,0,.35)',
        font: '14px -apple-system, BlinkMacSystemFont, sans-serif'
      });
      document.documentElement.appendChild(toast);
    }
    toast.textContent = ${JSON.stringify('MeetBridge: ' + message)};
    clearTimeout(window.__meetBridgeStreamDeckFeedbackTimer);
    window.__meetBridgeStreamDeckFeedbackTimer = setTimeout(() => toast.remove(), 5500);
  })()`;
  try {
    await meetView.webContents.executeJavaScript(code, true);
  } catch (error) {
    console.error('Could not show Meet control feedback:', error);
  }
}

function constantTimeKeyMatches(candidate) {
  if (typeof candidate !== 'string' || !streamDeckSecret) return false;
  const expectedBuffer = Buffer.from(streamDeckSecret, 'utf8');
  const candidateBuffer = Buffer.from(candidate, 'utf8');
  return expectedBuffer.length === candidateBuffer.length && crypto.timingSafeEqual(expectedBuffer, candidateBuffer);
}

function respondToStreamDeck(response, status, body) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

async function handleStreamDeckRequest(request, response) {
  const host = request.headers.host || '';
  if (host !== `127.0.0.1:${STREAM_DECK_PORT}`) return respondToStreamDeck(response, 403, { ok: false });
  if (request.method !== 'GET') return respondToStreamDeck(response, 405, { ok: false, message: 'GET only.' });

  let requestURL;
  try {
    requestURL = new URL(request.url, `http://127.0.0.1:${STREAM_DECK_PORT}`);
  } catch {
    return respondToStreamDeck(response, 400, { ok: false });
  }
  if (!constantTimeKeyMatches(requestURL.searchParams.get('key'))) {
    return respondToStreamDeck(response, 403, { ok: false });
  }

  const match = /^\/v1\/control\/([a-z-]+)$/.exec(requestURL.pathname);
  const action = STREAM_DECK_ACTIONS.find((entry) => entry.id === match?.[1]);
  if (!action) return respondToStreamDeck(response, 404, { ok: false, message: 'Unknown control.' });

  const result = await controlMeet(action.id);
  respondToStreamDeck(response, result.ok ? 200 : 409, result);
}

function startStreamDeckServer() {
  loadStreamDeckSecret();
  return new Promise((resolve) => {
    streamDeckServer = http.createServer((request, response) => {
      handleStreamDeckRequest(request, response).catch((error) => {
        console.error('Stream Deck request failed:', error);
        if (!response.headersSent) {
          respondToStreamDeck(response, 500, { ok: false, message: 'MeetBridge could not run this control.' });
        } else {
          response.destroy();
        }
      });
    });

    streamDeckServer.on('listening', () => {
      streamDeckServerError = null;
      resolve(true);
    });
    streamDeckServer.on('error', (error) => {
      streamDeckServerError = error;
      console.error('MeetBridge Stream Deck server could not start:', error);
      resolve(false);
    });
    streamDeckServer.listen(STREAM_DECK_PORT, '127.0.0.1');
  });
}

function requestedMediaTypes(details) {
  const mediaTypes = [...new Set((details?.mediaTypes || []).filter((type) => type === 'audio' || type === 'video'))];
  if (mediaTypes.length > 0) return mediaTypes;
  if (details?.mediaType === 'audio' || details?.mediaType === 'video') return [details.mediaType];
  return ['audio', 'video'];
}

async function requestMacOSMediaAccess(mediaTypes) {
  if (process.platform !== 'darwin') return true;

  for (const mediaType of mediaTypes) {
    const macOSMediaType = mediaType === 'audio' ? 'microphone' : 'camera';
    try {
      if (systemPreferences.getMediaAccessStatus(macOSMediaType) === 'granted') continue;
      if (!(await systemPreferences.askForMediaAccess(macOSMediaType))) return false;
    } catch {
      return false;
    }
  }

  return true;
}

function configurePermissions() {
  const meetSession = session.defaultSession;

  meetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    const requestingOriginURL = getOrigin(requestingOrigin);
    const embeddingOrigin = getOrigin(details?.embeddingOrigin || '');
    const topLevelOrigin = getOrigin(webContents?.getURL?.() || '');
    const meetOrigin = [requestingOriginURL, embeddingOrigin, topLevelOrigin].find(isMeetOrigin);
    const isDeviceCheck = isAppHome(webContents);
    if (!meetOrigin && !isDeviceCheck) return false;
    if (permission === 'media') {
      const origin = meetOrigin || APP_HOME_MEDIA_ORIGIN;
      const mediaType = details?.mediaType === 'audio' || details?.mediaType === 'video' ? details.mediaType : null;
      if (mediaType) return MEDIA_DECISIONS.get(mediaPermissionKey(origin, mediaType)) === true;
      return ['audio', 'video'].every((type) => MEDIA_DECISIONS.get(mediaPermissionKey(origin, type)) === true);
    }
    if (permission === 'display-capture') return Boolean(meetOrigin);
    return false;
  });

  meetSession.setPermissionRequestHandler(async (webContents, permission, callback, details) => {
    const requestingURL = details?.securityOrigin || details?.requestingUrl || webContents.getURL();
    const origin = getOrigin(requestingURL);
    const topLevelOrigin = getOrigin(webContents.getURL());
    const meetOrigin = isMeetOrigin(origin) ? origin : isMeetOrigin(topLevelOrigin) ? topLevelOrigin : null;
    const isDeviceCheck = isAppHome(webContents);
    if (!meetOrigin && !isDeviceCheck) return callback(false);

    if (permission === 'display-capture') return callback(Boolean(meetOrigin));
    if (permission !== 'media') return callback(false);

    const decisionOrigin = meetOrigin || APP_HOME_MEDIA_ORIGIN;
    const mediaTypes = requestedMediaTypes(details);
    const pendingTypes = mediaTypes.filter(
      (type) => MEDIA_DECISIONS.get(mediaPermissionKey(decisionOrigin, type)) !== true,
    );

    const requested =
      [pendingTypes.includes('audio') ? 'microphone' : null, pendingTypes.includes('video') ? 'camera' : null]
        .filter(Boolean)
        .join(' and ') || 'camera or microphone';

    if (pendingTypes.length > 0) {
      let userAllowed = false;
      try {
        const prompt = {
          type: 'question',
          title: 'Allow MeetBridge to use your devices?',
          message: `${meetOrigin ? 'Google Meet' : 'The MeetBridge device check'} is requesting access to your ${requested}.`,
          detail: meetOrigin
            ? 'After macOS grants access, MeetBridge will remember this approval for Google Meet on this Mac. You can clear it from the home screen.'
            : 'macOS may also ask you to allow access in System Settings.',
          buttons: ['Allow', 'Don’t Allow'],
          defaultId: 1,
          cancelId: 1,
        };
        const result = mainWindow
          ? await dialog.showMessageBox(mainWindow, prompt)
          : await dialog.showMessageBox(prompt);
        userAllowed = result.response === 0;
      } catch {
        userAllowed = false;
      }
      if (!userAllowed) return callback(false);
    }

    const systemAllowed = await requestMacOSMediaAccess(mediaTypes);
    if (!systemAllowed) {
      const options = {
        type: 'warning',
        title: 'Camera or microphone access is off',
        message: `macOS has not granted MeetBridge access to your ${requested}.`,
        detail:
          'Open System Settings > Privacy & Security, allow MeetBridge under Camera and Microphone, then quit and reopen MeetBridge.',
        buttons: ['OK'],
        defaultId: 0,
      };
      if (mainWindow) await dialog.showMessageBox(mainWindow, options);
      else await dialog.showMessageBox(options);
      return callback(false);
    }

    for (const type of mediaTypes) MEDIA_DECISIONS.set(mediaPermissionKey(decisionOrigin, type), true);
    if (meetOrigin && pendingTypes.length > 0 && !saveRememberedMeetApproval(decisionOrigin, pendingTypes)) {
      const options = {
        type: 'warning',
        title: 'Approval could not be saved',
        message: 'MeetBridge can use your devices for this session, but could not remember the approval for next time.',
        buttons: ['OK'],
        defaultId: 0,
      };
      if (mainWindow) await dialog.showMessageBox(mainWindow, options);
      else await dialog.showMessageBox(options);
    }
    callback(true);
  });

  meetSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      if (!isMeetOrigin(request.frame?.url || request.securityOrigin || '')) {
        callback(null);
        return;
      }

      desktopCapturer
        .getSources({ types: ['screen', 'window'] })
        .then(async (sources) => {
          if (sources.length === 0) return callback(null);
          const choices = sources.map((source) => source.name).concat('Cancel');
          const picked = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            title: 'Choose what to share',
            message: 'Select a screen or window to share with Google Meet.',
            buttons: choices,
            cancelId: choices.length - 1,
            defaultId: 0,
            noLink: true,
          });
          const source = sources[picked.response];
          callback(source ? { video: source } : null);
        })
        .catch(() => callback(null));
    },
    { useSystemPicker: true },
  );
}

const WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
};

// Electron has no address bar: the title shows the origin of every page that is not Meet or the home screen.
function titleOf(contents) {
  const url = committedURLs.get(contents);
  if (!url) return 'MeetBridge';
  if (url === APP_HOME_URL || isMeetURL(url)) return contents.getTitle();
  return isWebURL(url) ? getOrigin(url) : 'Untrusted page';
}

// The meeting names the window while it is shown or live.
function setWindowTitle() {
  mainWindow.setTitle(activeView === 'meet' || inCall ? titleOf(meetView.webContents) : 'MeetBridge');
}

function showOriginInTitle(contents) {
  const update = (event) => {
    // The shell never names the window by itself.
    if (contents === mainWindow?.webContents) return event.preventDefault();
    if (contents === meetView?.webContents) return setWindowTitle();
    const url = committedURLs.get(contents);
    if (url === APP_HOME_URL || isMeetURL(url)) return;
    event.preventDefault();
    BrowserWindow.fromWebContents(contents)?.setTitle(titleOf(contents));
  };
  contents.on('page-title-updated', update);
  // The committed URL: getURL() can already report a pending load while the old page is still shown.
  contents.on('did-navigate', (event, url) => {
    committedURLs.set(contents, url);
    update(event);
  });
}

// Applies to every window, popups included.
function secureWebContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (isStreamDeckControlURL(url) || !isWebURL(url)) return { action: 'deny' };
    // Overrides the page's window.open features, so a popup cannot hide the title bar that shows its origin.
    if (isMeetURL(url) || isGoogleAuthURL(url)) {
      const overrideBrowserWindowOptions = {
        frame: true,
        titleBarStyle: 'default',
        transparent: false,
        fullscreen: false,
        kiosk: false,
        alwaysOnTop: false,
      };
      return { action: 'allow', overrideBrowserWindowOptions };
    }
    openLinkWindow(url);
    return { action: 'deny' };
  });

  const guard = (event, url) => {
    if (url === APP_HOME_URL || url.startsWith('devtools:')) return;
    if (!isWebURL(url) || isStreamDeckControlURL(url)) event.preventDefault();
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);

  showOriginInTitle(contents);
}

// Other sites never replace the meeting window.
function openLinkWindow(url) {
  if (!linkWindow || linkWindow.isDestroyed()) {
    linkWindow = new BrowserWindow({ width: 1100, height: 800, webPreferences: WEB_PREFERENCES });
    linkWindow.on('closed', () => {
      linkWindow = null;
    });
  }
  linkWindow.loadURL(url);
  linkWindow.show();
  linkWindow.focus();
  return linkWindow;
}

function layoutMeet() {
  if (!meetView) return;
  const { width, height } = mainWindow.getContentBounds();
  meetView.setBorderRadius(htmlFullScreen ? 0 : 10);
  meetView.setBounds(
    htmlFullScreen
      ? { x: 0, y: 0, width, height }
      : { x: RAIL_WIDTH, y: PANEL_GAP, width: width - RAIL_WIDTH - PANEL_GAP, height: height - PANEL_GAP * 2 },
  );
}

// Google's pages have no dark theme of their own, so Chromium darkens them.
async function setMeetDark() {
  const debug = meetView?.webContents.debugger;
  // A light theme needs no debugger session.
  if (!debug || (!nativeTheme.shouldUseDarkColors && !debug.isAttached())) return;
  try {
    if (!debug.isAttached()) debug.attach();
    await debug.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: nativeTheme.shouldUseDarkColors });
  } catch (error) {
    console.error('Could not set dark mode for Meet:', error.message);
  }
}

function sendState() {
  if (!mainWindow) return;
  mainWindow.webContents.send('state', { view: activeView, inCall, fullScreen: mainWindow.isFullScreen() });
  setWindowTitle();
}

function setView(name) {
  if (!meetView || !VIEWS.some(({ id }) => id === name)) return;
  activeView = name;
  const { webContents } = meetView;
  if (name === 'meet' && !webContents.getURL()) webContents.loadURL(`https://${MEET_HOST}/`);
  meetView.setVisible(name === 'meet');
  (name === 'meet' ? webContents : mainWindow.webContents).focus();
  sendState();
}

// A full screen window cannot move, so the drag band would only block clicks there.
async function setMeetDrag(on) {
  const contents = meetView?.webContents;
  if (!contents) return;
  const oldKey = dragCSSKey;
  dragCSSKey = null;
  if (oldKey) await contents.removeInsertedCSS(oldKey).catch(() => {});
  if (on && isMeetURL(contents.getURL())) dragCSSKey = await contents.insertCSS(MEET_DRAG_CSS, { cssOrigin: 'user' });
}

async function checkCall() {
  const contents = meetView?.webContents;
  if (!contents || contents.isLoadingMainFrame()) return;
  const live =
    isMeetURL(contents.getURL()) &&
    (await contents.executeJavaScript(`(${runMeetBridgeControl.toString()})("in-call")`).catch(() => false));
  if (!meetView || live === inCall) return;
  inCall = live;
  contents
    .executeJavaScript(`document.documentElement.toggleAttribute('data-meetbridge-call', ${live})`)
    .catch(() => {});
  sendState();
}

// Never replace a live call without asking.
function loadMeeting(url) {
  const { webContents } = meetView;
  // The Meet homepage must not replace a Meet page that can hold a call.
  if (url === `https://${MEET_HOST}/` && onMeetPage()) return;
  if (!inCall) return webContents.loadURL(url);
  if (webContents.getURL() === url) return;
  dialog
    .showMessageBox(mainWindow, {
      type: 'question',
      message: 'Leave the current call?',
      detail: url,
      buttons: ['Stay in Call', 'Leave and Open Link'],
      defaultId: 0,
      cancelId: 0,
    })
    .then(({ response }) => {
      if (response === 1) meetView?.webContents.loadURL(url);
    });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 650,
    title: 'MeetBridge',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 20, y: 20 },
    backgroundColor: windowColor(),
    webPreferences: { ...WEB_PREFERENCES, preload: path.join(__dirname, 'preload.js') },
  });
  // Stream Deck controls and calls must keep running while another screen is shown.
  meetView = new WebContentsView({ webPreferences: { ...WEB_PREFERENCES, backgroundThrottling: false } });
  activeView = 'home';
  inCall = false;
  htmlFullScreen = false;
  dragCSSKey = null;
  mainWindow.contentView.addChildView(meetView);
  meetView.setVisible(false);
  // Before the first load, so Meet never paints light first.
  setMeetDark();

  const { webContents } = meetView;
  webContents.on('enter-html-full-screen', () => {
    htmlFullScreen = true;
    layoutMeet();
  });
  webContents.on('leave-html-full-screen', () => {
    htmlFullScreen = false;
    layoutMeet();
  });
  webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) dragCSSKey = null;
  });
  webContents.on('dom-ready', () => {
    setMeetDrag(!mainWindow?.isFullScreen());
    // Again for each page, in case the debugger detached.
    setMeetDark();
    if (isMeetURL(webContents.getURL())) webContents.insertCSS(MEET_TINT_CSS, { cssOrigin: 'user' });
  });
  mainWindow.on('enter-full-screen', () => {
    setMeetDrag(false);
    sendState();
  });
  mainWindow.on('leave-full-screen', () => {
    setMeetDrag(true);
    sendState();
  });
  mainWindow.on('resize', layoutMeet);

  const callCheck = setInterval(checkCall, 1000);
  mainWindow.on('closed', () => {
    clearInterval(callCheck);
    // Electron keeps child pages alive after their window closes, which would leave a call running.
    webContents.close();
    mainWindow = null;
    meetView = null;
  });

  // The shell is the app's own page and never goes anywhere else.
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('did-finish-load', sendState);
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  layoutMeet();
}

function createWindow(targetURL = null) {
  if (targetURL && !isMeetURL(targetURL)) return openLinkWindow(targetURL);

  const created = !mainWindow || mainWindow.isDestroyed();
  if (created) createMainWindow();
  else {
    mainWindow.show();
    mainWindow.focus();
  }

  if (targetURL) {
    loadMeeting(targetURL);
    setView('meet');
  } else if (created) {
    setView('home');
  }

  return mainWindow;
}

function isGoogleAuthURL(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' && (url.hostname === 'accounts.google.com' || url.hostname === 'consent.google.com')
    );
  } catch {
    return false;
  }
}

nativeTheme.on('updated', () => {
  mainWindow?.setBackgroundColor(windowColor());
  setMeetDark();
});

ipcMain.handle('open-meeting', (event, value) => {
  if (!isAppHome(event.sender)) {
    return { ok: false, message: 'Only the MeetBridge home screen can open a link.' };
  }
  const targetURL = normalizeMeetURL(value);
  if (!targetURL) {
    return { ok: false, message: 'Enter an https://meet.google.com meeting link.' };
  }
  createWindow(targetURL);
  return { ok: true, message: 'Opening the meeting in MeetBridge…' };
});

ipcMain.handle('set-view', (event, name) => {
  if (event.sender === mainWindow?.webContents) setView(name);
});

ipcMain.handle('forget-meet-media-approval', (event) => {
  if (!isAppHome(event.sender)) {
    return { ok: false, message: 'Open the MeetBridge home screen to change saved approvals.' };
  }
  if (!forgetRememberedMeetApprovals()) {
    return { ok: false, message: 'MeetBridge could not clear the saved approval.' };
  }
  return {
    ok: true,
    message: 'Saved Google Meet approval cleared. MeetBridge will ask again next time; macOS access remains enabled.',
  };
});

ipcMain.handle('get-stream-deck-controls', (event) => {
  if (!isAppHome(event.sender)) {
    return { ok: false, message: 'Open the MeetBridge home screen to view Stream Deck setup.' };
  }
  if (!streamDeckServer || !streamDeckServer.listening) {
    return {
      ok: false,
      message:
        streamDeckServerError?.code === 'EADDRINUSE'
          ? 'MeetBridge could not start Stream Deck controls because its local port is already in use.'
          : 'MeetBridge could not start its local Stream Deck controls.',
      actions: [],
    };
  }
  return { ok: true, message: 'Local controls are ready while MeetBridge is open.', actions: streamDeckControlURLs() };
});

ipcMain.handle('copy-stream-deck-control-url', (event, actionId) => {
  if (!isAppHome(event.sender)) {
    return { ok: false, message: 'Open the MeetBridge home screen to copy a Stream Deck URL.' };
  }
  const matchingURL = streamDeckControlURLs().find((action) => action.id === actionId)?.url;
  if (!matchingURL) return { ok: false, message: 'That Stream Deck action is unavailable.' };
  clipboard.writeText(matchingURL);
  return { ok: true };
});

function handleOpenURL(value) {
  if (isStreamDeckControlURL(value)) {
    dispatchStreamDeckAction(streamDeckActionFromURL(value));
    return;
  }

  const appURL = parseAppURL(value);
  if (appURL) {
    if (app.isReady()) createWindow(appURL);
    else pendingURL = appURL;
    return;
  }

  if (isMeetURL(value)) {
    if (app.isReady()) createWindow(value);
    else pendingURL = value;
    return;
  }

  if (isWebURL(value)) {
    if (app.isReady()) createWindow(value);
    else pendingURL = value;
  }
}

// macOS delivers URL events during launch, so register before app.whenReady().
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleOpenURL(url);
});

if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient(APP_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient(APP_SCHEME);
}

const hasSingleInstance = app.requestSingleInstanceLock();
if (!hasSingleInstance) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const targetURL = launchTargetFromArguments(argv);
    if (targetURL) createWindow(targetURL);
    else if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('web-contents-created', (_event, contents) => secureWebContents(contents));

  app.whenReady().then(async () => {
    loadRememberedMeetApprovals();
    configurePermissions();
    loadTheme();
    setApplicationMenu();
    await startStreamDeckServer();
    const targetURL = pendingURL || launchTargetFromArguments(process.argv);
    createWindow(targetURL);
    if (pendingStreamDeckAction) {
      const action = pendingStreamDeckAction;
      pendingStreamDeckAction = null;
      setTimeout(() => dispatchStreamDeckAction(action), 1000);
    }
  });

  app.on('before-quit', () => {
    if (streamDeckServer?.listening) streamDeckServer.close();
  });

  app.on('activate', () => {
    if (!mainWindow) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

module.exports = { appearanceMenu };
