'use strict';

const $ = (id) => document.getElementById(id);
const bridge = window.api;

const state = {
  env: null,
  mode: 'snap',
  settings: {},
  hexInfo: null,
  ipe: null,
  ports: [],
  busy: false,
};

function appendLog(text, level = 'info') {
  const now = new Date();
  const ts = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, '0')).join(':');
  const line = document.createElement('div');
  line.className = 'log-line ' + level;
  line.textContent = `[${ts}] ${text}`;
  $('log').appendChild(line);
  $('log').scrollTop = $('log').scrollHeight;
}

function setStatus(el, text, cls = '') {
  el.textContent = text;
  el.className = (el.id === 'hex-info' ? 'hex-info' : 'status-line') + (cls ? ' ' + cls : '');
}

function setResult(text, cls = '') {
  const el = $('result-text');
  el.textContent = text;
  el.className = 'result-text' + (cls ? ' ' + cls : '');
}

function setAn1Banner(show) {
  $('an1-banner').hidden = !show;
}

function setProgress(current, total, label) {
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  $('progress-label').textContent = label || '进行中';
  $('progress-pct').textContent = pct + '%';
  $('progress-fill').style.width = pct + '%';
}

function setBusy(busy) {
  state.busy = busy;
  $('btn-flash').disabled = busy;
  $('btn-cancel').disabled = !busy;
  $('tab-snap').disabled = busy;
  $('tab-serial').disabled = busy;
  $('ipe-browse').disabled = busy;
  $('ipe-detect').disabled = busy;
  $('ipe-test').disabled = busy;
  $('hex-browse').disabled = busy;
  $('port-refresh').disabled = busy;
  $('an1-wait').disabled = busy;
}

function applyIpeStatus(ipe) {
  state.ipe = ipe;
  $('ipe-path').value = ipe.path || '';
  const el = $('ipe-status');
  if (!ipe.exists) {
    setStatus(el, '未找到 MPLAB X IPE：请安装后重试，或点「浏览…」手动指定 ipecmd 路径。', 'error');
    return;
  }
  if (!ipe.executable) {
    setStatus(el, `找到 ${ipe.path}，但没有执行权限。macOS/Linux 可执行 chmod +x 后重试。`, 'warn');
    return;
  }
  const label = ipe.source === 'auto' ? `自动发现 MPLAB X IPE ${ipe.version || ''}`
    : ipe.source === 'env' ? '来自环境变量 IPE'
    : ipe.source === 'setting' ? '使用手动设置的路径'
    : '已定位烧录工具';
  setStatus(el, `${label}：${ipe.path}`, 'ok');
}

async function refreshIpe(settingPath) {
  const ipe = await bridge.discoverIpe(settingPath === undefined ? $('ipe-path').value.trim() : settingPath);
  applyIpeStatus(ipe);
  return ipe;
}

async function loadPorts(prefer = '') {
  state.ports = await bridge.listPorts();
  const sel = $('port-select');
  sel.innerHTML = '';
  if (!state.ports.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '（未检测到串口）';
    sel.appendChild(opt);
    setStatus($('port-status'), '未检测到串口设备：请确认 Type-C 已连接且驱动正常', 'warn');
    return;
  }
  for (const p of state.ports) {
    const opt = document.createElement('option');
    opt.value = p.path;
    const tag = p.likely ? ' ★' : '';
    opt.textContent = `${p.path}${tag}${p.friendlyName ? ' - ' + p.friendlyName : ''}${p.manufacturer ? ' (' + p.manufacturer + ')' : ''}`;
    sel.appendChild(opt);
  }
  const target = prefer || state.settings.port || (state.ports.find((p) => p.likely) || state.ports[0]).path;
  if ([...sel.options].some((o) => o.value === target)) sel.value = target;
  const chosen = state.ports.find((p) => p.path === sel.value);
  setStatus($('port-status'), `共 ${state.ports.length} 个串口，★ 为疑似米卡设备（MCP2221 / USB 串口）`, chosen && chosen.likely ? 'ok' : '');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderHexInfo(info) {
  const el = $('hex-info');
  if (!info) {
    setStatus(el, '尚未选择 hex 文件');
    return;
  }
  const hex = (n) => '0x' + n.toString(16).toUpperCase().padStart(4, '0');
  const lines = [`<b>${escapeHtml(info.name)}</b>  md5: ${info.md5}`];
  let warn = '';
  if (info.kind === 'bootloader') {
    lines.push(`引导块 hex：程序字节 ${info.byteCount}  保留区 0x1000-0x15FF 占 ${info.reservedBytes} 字节  应用扇区: 0 个`);
    if (state.mode === 'serial') {
      warn = '这是引导块 hex，串口模式仅支持应用 hex；请切换到「MPLAB SNAP 烧录」。';
    } else {
      lines.push('已识别为 bootloader 引导块 hex，可直接用 SNAP 烧录。');
    }
  } else {
    const range = info.sectorCount ? `  范围: ${hex(info.firstSector)}..${hex(info.lastSector)}` : '';
    lines.push(`程序字节: ${info.byteCount}  应用扇区: ${info.sectorCount} 个${range}`);
    lines.push('保留扇区 0x1000-0x15FF 自动跳过');
    if (state.mode === 'snap' && info.bootBytes === 0 && info.minAddr >= 0x0800) {
      warn = '提示：这是 0x0800 起的应用 hex；SNAP 整片烧录通常需要 0x0000 起的版本。';
    } else if (state.mode === 'serial' && info.bootBytes > 0) {
      warn = `提示：该 hex 含 ${info.bootBytes} 字节引导区数据，串口模式只会烧录 0x0800 起的应用区。`;
    }
  }
  el.innerHTML = lines.join('<br>') + (warn ? '<br><b>' + warn + '</b>' : '');
  el.className = 'hex-info' + (warn ? (state.mode === 'serial' && info.kind === 'bootloader' ? ' error' : ' warn') : '');
}

async function loadHex(p) {
  const path = (p === undefined ? $('hex-path').value : p || '').trim();
  if (!path) {
    state.hexInfo = null;
    renderHexInfo(null);
    return;
  }
  try {
    state.hexInfo = await bridge.analyzeHex(path);
    $('hex-path').value = path;
    renderHexInfo(state.hexInfo);
    await bridge.saveSettings({ hexPath: path });
  } catch (err) {
    state.hexInfo = null;
    setStatus($('hex-info'), 'HEX 解析失败：' + err.message, 'error');
  }
}

function setMode(mode) {
  state.mode = mode;
  $('tab-snap').classList.toggle('active', mode === 'snap');
  $('tab-serial').classList.toggle('active', mode === 'serial');
  $('snap-panel').hidden = mode !== 'snap';
  $('serial-panel').hidden = mode !== 'serial';
  $('guide-snap').hidden = mode !== 'snap';
  $('guide-serial').hidden = mode !== 'serial';
  $('guide-title').textContent = mode === 'snap' ? 'SNAP 烧录要点' : 'Type-C 串口烧录要点';
  setResult('');
  setProgress(0, 0, '就绪');
  setAn1Banner(false);
  renderHexInfo(state.hexInfo);
  bridge.saveSettings({ mode });
}

async function startFlash() {
  if (state.busy) return;
  setResult('');
  setAn1Banner(false);
  $('log').textContent = '';
  setProgress(0, state.mode === 'snap' ? 4 : (state.hexInfo ? state.hexInfo.sectorCount : 1), '准备中');

  const hexPath = $('hex-path').value.trim();
  if (!hexPath) {
    setResult('请先选择 hex 文件', 'error');
    appendLog('请先选择 hex 文件', 'error');
    return;
  }
  if (!state.hexInfo) await loadHex(hexPath);
  if (!state.hexInfo) {
    setResult('hex 文件无效', 'error');
    return;
  }
  if (state.mode === 'serial' && state.hexInfo.serialError) {
    setResult(state.hexInfo.serialError, 'error');
    appendLog(state.hexInfo.serialError, 'error');
    return;
  }

  setBusy(true);
  try {
    if (state.mode === 'snap') {
      const ipePath = $('ipe-path').value.trim();
      const ipe = await bridge.discoverIpe(ipePath);
      if (!ipe.exists || !ipe.executable) {
        throw new Error('未找到可用的 MPLAB X IPE 烧录工具，请安装或手动设置 ipecmd 路径');
      }
      await bridge.saveSettings({ ipePath });
      appendLog(`SNAP 模式：${ipePath}`, 'ok');
      appendLog(`固件：${hexPath}  md5 ${state.hexInfo.md5}`);
      await bridge.flashSnap({ hexPath, ipePath });
    } else {
      const port = $('port-select').value;
      const baud = Number($('baud-select').value);
      const waitAn1 = $('an1-wait').checked;
      if (!port) throw new Error('请先选择串口设备');
      await bridge.saveSettings({ port, baud, waitAn1 });
      appendLog(`串口模式：${port} @ ${baud}${waitAn1 ? '（等待按 AN1 进入烧录模式）' : ''}`, 'ok');
      appendLog(`固件：${hexPath}  md5 ${state.hexInfo.md5}  应用扇区 ${state.hexInfo.sectorCount} 个`);
      await bridge.flashSerial({ hexPath, port, baud, waitAn1 });
    }
  } catch (err) {
    setAn1Banner(false);
    appendLog(err.message, 'error');
    setResult(err.message, 'error');
    setBusy(false);
  }
}

function bind() {
  $('tab-snap').addEventListener('click', () => !state.busy && setMode('snap'));
  $('tab-serial').addEventListener('click', () => !state.busy && setMode('serial'));

  $('ipe-browse').addEventListener('click', async () => {
    const p = await bridge.pickIpe();
    if (p) { await bridge.saveSettings({ ipePath: p }); await refreshIpe(p); }
  });
  $('ipe-detect').addEventListener('click', async () => {
    await bridge.saveSettings({ ipePath: '' });
    await refreshIpe('');
  });
  $('ipe-test').addEventListener('click', async () => {
    const p = $('ipe-path').value.trim();
    $('ipe-status').textContent = '正在读取器件 ID…';
    const r = await bridge.testIpe(p);
    setStatus($('ipe-status'), r.message, r.ok ? 'ok' : 'error');
  });

  $('port-refresh').addEventListener('click', () => loadPorts($('port-select').value));
  $('an1-wait').addEventListener('change', () => bridge.saveSettings({ waitAn1: $('an1-wait').checked }));
  $('hex-browse').addEventListener('click', async () => {
    const p = await bridge.pickHex();
    if (p) await loadHex(p);
  });
  $('hex-path').addEventListener('change', () => loadHex());
  $('btn-flash').addEventListener('click', startFlash);
  $('btn-cancel').addEventListener('click', () => bridge.cancelFlash());
  $('log-clear').addEventListener('click', () => { $('log').textContent = ''; });

  for (const [id, url] of [
    ['link-ipe', state.env.ipeDownloadUrl],
    ['link-bootloader-github', 'https://github.com/HonestQiao/aimika-bootloader'],
    ['link-bootloader-gitee', 'https://gitee.com/honestqiao/aimika-bootloader'],
    ['link-sdk-github', 'https://github.com/HonestQiao/aimika_bridge-sdk'],
    ['link-sdk-gitee', 'https://gitee.com/honestqiao/aimika_bridge-sdk'],
    ['link-flasher-github', 'https://github.com/HonestQiao/aimika-flasher'],
    ['link-flasher-gitee', 'https://gitee.com/honestqiao/aimika-flasher'],
  ]) {
    if (url) $(id).href = url;
    $(id).addEventListener('click', (e) => { e.preventDefault(); bridge.openExternal($(id).href); });
  }

  bridge.onLog(({ text, level }) => appendLog(text, level));
  bridge.onProgress(({ current, total, label }) => {
    setAn1Banner(/AN1/i.test(label || ''));
    setProgress(current, total, label);
  });
  bridge.onDone((r) => {
    setBusy(false);
    setAn1Banner(false);
    if (r.ok) {
      setResult('✓ ' + r.message, 'ok');
      appendLog(r.message, 'ok');
    } else {
      setResult('✗ ' + r.message, 'error');
      if (r.code === 9) appendLog('排查建议：检查 SNAP USB 连接与驱动，板子需经 Type-C 供电', 'warn');
    }
  });
}

async function init() {
  state.env = await bridge.getEnv();
  state.settings = state.env.settings || {};
  const pf = state.env.platform;
  $('platform-badge').textContent = pf === 'win32' ? 'Windows' : pf === 'darwin' ? 'macOS' : 'Linux';
  setMode(state.settings.mode === 'serial' ? 'serial' : 'snap');
  $('baud-select').value = String(state.settings.baud || 115200);
  $('an1-wait').checked = state.settings.waitAn1 !== false;
  await refreshIpe(state.settings.ipePath || '');
  await loadPorts();
  if (state.settings.hexPath) await loadHex(state.settings.hexPath);
  bind();
  appendLog(`Aimika Flasher 已就绪（${$('platform-badge').textContent}）`);
  appendLog(state.ipe.exists ? `烧录工具：${state.ipe.path}` : '未自动找到 MPLAB X IPE，可在上方手动设置路径', state.ipe.exists ? 'ok' : 'warn');
}

init().catch((err) => appendLog('初始化失败：' + err.message, 'error'));
