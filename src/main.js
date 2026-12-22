const { app, BrowserWindow, ipcMain, Menu, clipboard, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Oci } = require('./oci');
const { Tunnel } = require('./tunnel');

const title = 'Bastion Bridge';
const isMac = process.platform === 'darwin';
const oci = new Oci();
const root = app.getPath('userData');
const settings = path.join(root, 'connection.json');
const page = path.join(__dirname, 'index.html');
let window;
let pendingSave = Promise.resolve();
let quitting = false;
let quitReady = false;

const protocols = ['ssh', 'rdp'];
const tunnels = Object.fromEntries(protocols.map(protocol => [
  protocol,
  new Tunnel(oci, path.join(root, 'known_hosts'), state => {
    if (window && !window.isDestroyed()) window.webContents.send('tunnel:state', { protocol, state });
  }),
]));
let saved;

function getTunnel(protocol) {
  if (!protocols.includes(protocol)) throw new Error('Select SSH or RDP.');
  return tunnels[protocol];
}

function draftFrom(value = {}) {
  const text = (input, length) => typeof input === 'string' ? input.slice(0, length) : '';
  const item = input => input?.id ? { id: text(input.id, 300), name: text(input.name, 600) } : null;
  const protocol = value.protocol === 'rdp' ? 'rdp' : 'ssh';
  return {
    profile: text(value.profile, 200),
    region: text(value.region, 100),
    bastionCompartment: item(value.bastionCompartment),
    targetCompartment: item(value.targetCompartment),
    bastion: item(value.bastion),
    instance: item(value.instance),
    protocol,
    targetPort: text(value.targetPort ?? (protocol === 'ssh' ? '22' : '3389'), 5),
    localPort: text(value.localPort ?? (protocol === 'ssh' ? '2222' : '13389'), 5),
    username: text(value.username ?? 'opc', 64),
  };
}

async function loadSettings() {
  if (saved) return saved;
  let value = {};
  try {
    value = JSON.parse(await fs.readFile(settings, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('The saved connections could not be read.');
  }
  const selected = (value.selected ?? value.protocol) === 'rdp' ? 'rdp' : 'ssh';
  const source = value.drafts || { [selected]: value };
  const drafts = Object.fromEntries(protocols.map(protocol => [
    protocol, source[protocol] ? draftFrom({ ...source[protocol], protocol }) : null,
  ]));
  saved = { selected, drafts };
  return saved;
}

function saveSettings() {
  const serialized = JSON.stringify(saved, null, 2) + '\n';
  const next = pendingSave.catch(() => {}).then(async () => {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.writeFile(settings + '.tmp', serialized, { mode: 0o600 });
    await fs.rename(settings + '.tmp', settings);
  });
  pendingSave = next;
  return next;
}

async function saveDraft(input) {
  const draft = draftFrom(input);
  const state = await loadSettings();
  state.selected = draft.protocol;
  state.drafts[draft.protocol] = draft;
  await saveSettings();
  return draft;
}

function handle(channel, action) {
  ipcMain.handle(channel, async (event, input) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { error: 'This action is only available from the app window.' };
    }
    try {
      return { value: await action(input) };
    } catch (error) {
      return { error: error.message };
    }
  });
}

handle('app:init', async () => ({
  ...(await loadSettings()),
  sessions: Object.fromEntries(protocols.map(protocol => [protocol, tunnels[protocol].state])),
}));
handle('app:save', saveDraft);
handle('oci:profiles', () => oci.identities());
handle('oci:regions', input => oci.regions(input));
handle('oci:compartments', input => oci.compartments(input));
handle('oci:bastions', input => oci.resources(input, 'bastion'));
handle('oci:instances', input => oci.resources(input, 'instance'));
handle('tunnel:start', input => {
  const draft = draftFrom(input);
  return getTunnel(draft.protocol).start(draft);
});
handle('tunnel:stop', protocol => getTunnel(protocol).stop());
handle('tunnel:copy', protocol => {
  const { state } = getTunnel(protocol);
  if (state.phase !== 'active') throw new Error('Start a tunnel first.');
  clipboard.writeText(state.command);
});
handle('tunnel:rdp', async () => {
  const tunnel = tunnels.rdp;
  if (tunnel.state.phase !== 'active') throw new Error('Start an RDP tunnel first.');
  const file = path.join(tunnel.run.directory, 'Bastion Bridge.rdp');
  await fs.writeFile(file, `full address:s:${tunnel.state.endpoint}\r\nprompt for credentials:i:1\r\n`, { mode: 0o600 });
  const error = await shell.openPath(file);
  if (error) throw new Error('No Remote Desktop client could open the connection. Copy the address into your RDP client.');
});

function createWindow() {
  window = new BrowserWindow({
    title,
    width: 1060,
    height: 785,
    minWidth: 740,
    minHeight: 630,
    ...(isMac ? { titleBarStyle: 'hiddenInset' } : { autoHideMenuBar: true }),
    backgroundColor: '#f6f5ef',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.loadFile(page);
  window.on('closed', () => { window = null; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window && app.isReady()) createWindow();
    window?.show();
    window?.focus();
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: title, submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]));
    createWindow();
    app.on('activate', () => { if (!window && !quitting) createWindow(); });
  });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
  app.on('before-quit', event => {
    if (quitReady) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    Promise.allSettled([...protocols.map(protocol => tunnels[protocol].stop()), pendingSave]).then(() => {
      quitReady = true;
      app.quit();
    });
  });
}
