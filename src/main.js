'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { SerialPort } = require('serialport');
const { analyzeHex, serialValidationError } = require('./core/hex');
const { SerialFlasher } = require('./core/protocol');
const { discoverIpe, runSnapFlash, testSnapConnection, IPE_DOWNLOAD_URL } = require('./core/snap');
const { loadSettings, saveSettings } = require('./core/settings');

let win = null;
let cancelled = false;
let activeChild = null;
let activeSerial = null;

function settingsDir() {
  return app.getPath('userData');
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function emitLog(text, level = 'info') {
  send('flash:log', { text, level });
}

function resetCancel() {
  cancelled = false;
  activeChild = null;
  activeSerial = null;
}

function cancelActive() {
  cancelled = true;
  if (activeChild && !activeChild.killed) {
    try { activeChild.kill(); } catch (_) { /* ignore */ }
  }
  if (activeSerial) {
    activeSerial.close().catch(() => {});
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 940,
    minHeight: 660,
    title: 'Aimika Flasher - AI 米卡烧录工具',
    backgroundColor: '#12151c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('closed', () => { win = null; cancelActive(); });
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('env:get', async () => {
  const settings = loadSettings(settingsDir());
  let ports = [];
  try { ports = await listPorts(); } catch (_) { /* ignore */ }
  return {
    platform: process.platform,
    arch: process.arch,
    userData: settingsDir(),
    settings,
    ipe: discoverIpe({ settingPath: settings.ipePath }),
    ports,
    ipeDownloadUrl: IPE_DOWNLOAD_URL,
  };
});

async function listPorts() {
  const list = await SerialPort.list();
  return list.map((p) => ({
    path: p.path,
    manufacturer: p.manufacturer || '',
    serialNumber: p.serialNumber || '',
    friendlyName: p.friendlyName || '',
    pnpId: p.pnpId || '',
    likely: /MCP2221|usbmodem|usbserial|ttyACM|ttyUSB|COM\d/i.test(
      [p.path, p.manufacturer, p.friendlyName, p.pnpId].join(' '),
    ),
  }));
}

ipcMain.handle('ports:list', async () => listPorts());

ipcMain.handle('settings:save', (_e, patch) => saveSettings(settingsDir(), patch || {}));

ipcMain.handle('ipe:discover', (_e, settingPath) => discoverIpe({ settingPath: settingPath || '' }));

ipcMain.handle('ipe:test', async (_e, ipePath) => {
  if (!ipePath || !discoverIpe({ settingPath: ipePath }).executable) {
    return { ok: false, message: 'IPE 路径不存在或不可执行，请在设置中重新指定' };
  }
  try {
    const r = await testSnapConnection({
      ipePath,
      onChild: (c) => { activeChild = c; },
    });
    return {
      ok: r.ok,
      deviceId: r.deviceId,
      message: r.ok
        ? `连接正常，器件 ID ${r.deviceId}（PIC18F27Q10）`
        : (r.deviceId ? `读到的器件 ID 为 ${r.deviceId}，不是预期的 0x7100` : '未读到器件 ID，请检查 SNAP 与目标板连接'),
    };
  } catch (err) {
    return { ok: false, message: err.message };
  } finally {
    activeChild = null;
  }
});

ipcMain.handle('dialog:hex', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 Intel HEX 固件',
    properties: ['openFile'],
    filters: [{ name: 'Intel HEX', extensions: ['hex'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:ipe', async () => {
  const ext = process.platform === 'win32' ? 'exe' : 'sh';
  const r = await dialog.showOpenDialog(win, {
    title: '选择 MPLAB X IPE 命令工具（ipecmd）',
    properties: ['openFile'],
    filters: [{ name: `ipecmd.${ext}`, extensions: [ext] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('hex:analyze', (_e, hexPath) => {
  const info = analyzeHex(hexPath);
  info.serialError = serialValidationError(info);
  delete info.sectors;   // 仅返回摘要给界面
  return info;
});

ipcMain.handle('flash:cancel', async () => {
  cancelActive();
  return true;
});

ipcMain.handle('open:external', async (_e, url) => {
  const allow = /^https:\/\/(www\.microchip\.com|github\.com|gitee\.com)\//i.test(url || '');
  if (allow) await shell.openExternal(url);
});

ipcMain.handle('flash:snap', async (_e, opts) => {
  resetCancel();
  const { hexPath, ipePath } = opts || {};
  let step = 0;
  const filteredLog = (text) => {
    emitLog(text);
    if (text.startsWith('== ')) {
      step += 1;
      send('flash:progress', { current: step, total: 4, label: text.replace(/^==\s*|\s*==$/g, '') });
    }
  };
  try {
    await runSnapFlash({
      ipePath,
      hexPath,
      log: filteredLog,
      isCancelled: () => cancelled,
      onChild: (c) => { activeChild = c; },
    });
    send('flash:done', { ok: true, message: 'SNAP 烧录完成' });
    return { ok: true };
  } catch (err) {
    emitLog(err.message, 'error');
    const result = { ok: false, code: err.code || 1, message: err.message };
    send('flash:done', result);
    return result;
  } finally {
    activeChild = null;
  }
});

ipcMain.handle('flash:serial', async (_e, opts) => {
  resetCancel();
  const { hexPath, port, baud, waitAn1 } = opts || {};
  const info = analyzeHex(hexPath);
  const bad = serialValidationError(info);
  if (bad) throw new Error(bad);
  const flasher = new SerialFlasher({
    portPath: port,
    baudRate: Number(baud) || 115200,
    log: (text) => emitLog(text),
    progress: (p) => send('flash:progress', { ...p, label: '逐扇区烧录' }),
    isCancelled: () => cancelled,
  });
  activeSerial = flasher;
  try {
    await flasher.connect();
    if (waitAn1) {
      send('flash:progress', { current: 0, total: info.sectors.length, label: '请按 AN1 复位键…' });
    }
    await flasher.flash(info.sectors, { waitAn1: !!waitAn1 });
    send('flash:done', { ok: true, message: 'Type-C 串口烧录完成' });
    return { ok: true };
  } catch (err) {
    if (err.code !== 'CANCELLED') emitLog(err.message, 'error');
    const result = { ok: false, code: err.code || 1, message: err.message };
    send('flash:done', result);
    return result;
  } finally {
    await flasher.close();
    activeSerial = null;
  }
});
