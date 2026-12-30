'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DEVICE = '18F27Q10';
const EXPECTED_DEVICE_ID = '0x7100';
const IPE_DOWNLOAD_URL = 'https://www.microchip.com/en-us/tools-resources/develop/mplab-x-ide';

const LOG_FILTER = /Device Id|Succeeded|Failed|Fail|Error|Verify|complete|not found/i;
const LOG_EXCLUDE = /Retries|Vendor/i;

function versionCompare(a, b) {
  const pa = a.replace(/^v/i, '').split(/[.\-_]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/i, '').split(/[.\-_]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function isExecutable(p, platform, fsApi) {
  try {
    const st = fsApi.statSync(p);
    if (!st.isFile()) return false;
    return platform === 'win32' ? /\.(exe|bat|cmd)$/i.test(p) : (st.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

const pathFor = (platform) => (platform === 'win32' ? path.win32 : path.posix);

/** 在给定 MPLABX 根目录下按版本倒序查找 ipecmd。 */
function scanRoot(root, platform, fsApi) {
  const P = pathFor(platform);
  const exe = platform === 'win32' ? 'ipecmd.exe' : 'ipecmd.sh';
  const out = [];
  if (!fsApi.existsSync(root)) return out;
  let entries;
  try { entries = fsApi.readdirSync(root); } catch (_) { return out; }
  for (const name of entries) {
    if (!/^v\d/i.test(name)) continue;
    const p = P.join(root, name, 'mplab_platform', 'mplab_ipe', exe);
    if (fsApi.existsSync(p)) {
      out.push({ path: p, version: name, executable: isExecutable(p, platform, fsApi) });
    }
  }
  return out.sort((a, b) => versionCompare(b.version, a.version));
}

function platformRoots(platform, env) {
  const P = pathFor(platform);
  const home = env.HOME || env.USERPROFILE || '';
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      P.join(pf, 'Microchip', 'MPLABX'),
      P.join(pf86, 'Microchip', 'MPLABX'),
      ...(env.LOCALAPPDATA ? [P.join(env.LOCALAPPDATA, 'Microchip', 'MPLABX')] : []),
    ];
  }
  if (platform === 'darwin') {
    return [
      '/Applications/microchip/mplabx',
      ...(home ? [P.join(home, 'Applications', 'microchip', 'mplabx')] : []),
    ];
  }
  return [
    '/opt/microchip/mplabx',
    '/usr/local/microchip/mplabx',
    ...(home ? [P.join(home, 'microchip', 'mplabx'), P.join(home, 'mplabx')] : []),
  ];
}

/**
 * 跨平台自动发现 MPLAB X IPE：
 * 用户设置 > 环境变量 IPE > 平台默认安装目录（取最新可执行版本）。
 */
function discoverIpe(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fsApi = opts.fsApi || fs;
  const settingPath = (opts.settingPath || '').trim();
  const exe = platform === 'win32' ? 'ipecmd.exe' : 'ipecmd.sh';

  if (settingPath) {
    return {
      path: settingPath,
      source: 'setting',
      version: null,
      exists: fsApi.existsSync(settingPath),
      executable: isExecutable(settingPath, platform, fsApi),
      candidates: [],
    };
  }

  const envPath = (env.IPE || '').trim();
  if (envPath && fsApi.existsSync(envPath)) {
    return {
      path: envPath,
      source: 'env',
      version: null,
      exists: true,
      executable: isExecutable(envPath, platform, fsApi),
      candidates: [],
    };
  }

  const candidates = [];
  for (const root of platformRoots(platform, env)) {
    candidates.push(...scanRoot(root, platform, fsApi));
  }
  candidates.sort((a, b) => versionCompare(b.version, a.version));
  const best = candidates.find((c) => c.executable) || candidates[0];
  return {
    path: best ? best.path : null,
    source: best ? 'auto' : null,
    version: best ? best.version : null,
    exists: !!best,
    executable: best ? best.executable : false,
    exeName: exe,
    candidates: candidates.map((c) => c.path),
  };
}

function defaultSpawn(ipePath, args) {
  return spawn(ipePath, args, { windowsHide: true });
}

/** 执行单步 ipecmd，输出过滤日志，并做「未找到编程器」早停。 */
function runIpeStep(opts) {
  const { ipePath, args, log = () => {}, spawnFn = defaultSpawn, isCancelled = () => false, onChild = null } = opts;
  return new Promise((resolve, reject) => {
    if (isCancelled()) return reject(Object.assign(new Error('用户已取消烧录'), { code: 'CANCELLED' }));
    let child;
    try {
      child = spawnFn(ipePath, ['-P' + DEVICE, '-TPSNAP', ...args]);
      if (onChild) onChild(child);
    } catch (err) {
      return reject(err);
    }
    let output = '';
    const push = (chunk) => {
      output += chunk.toString();
      for (const line of chunk.toString().split(/\r?\n/)) {
        const s = line.trim().slice(0, 160);
        if (s && LOG_FILTER.test(s) && !LOG_EXCLUDE.test(s)) log(s);
      }
    };
    if (child.stdout) child.stdout.on('data', push);
    if (child.stderr) child.stderr.on('data', push);
    child.on('error', (err) => reject(Object.assign(new Error(`无法执行烧录工具: ${err.message}`), { code: 1 })));
    child.on('close', (rc) => {
      if (/Programmer not found/i.test(output)) {
        return reject(Object.assign(
          new Error('未检测到 MPLAB SNAP 编程器：请检查 SNAP 的 USB 连接/驱动（拔插一次试试）后重试，后续步骤已跳过。'),
          { code: 9 },
        ));
      }
      if (rc !== 0) {
        return reject(Object.assign(new Error(`步骤失败 (rc=${rc})，已中止。`), { code: rc || 1 }));
      }
      resolve(output);
    });
  });
}

/** 四步 SNAP 烧录流程，与 firmware/flash.sh 完全一致。 */
async function runSnapFlash(opts) {
  const { ipePath, hexPath, log = () => {}, spawnFn = defaultSpawn, isCancelled = () => false, onChild = null, fsApi = fs } = opts;
  if (!ipePath || !fsApi.existsSync(ipePath)) {
    throw new Error('未找到可用的 MPLAB X IPE 烧录工具，请在设置中指定 ipecmd 路径。');
  }
  if (!hexPath || !fsApi.existsSync(hexPath)) {
    throw new Error(`找不到 hex 文件: ${hexPath || ''}`);
  }
  const argHex = '-F' + hexPath;
  const steps = [
    ['1 读器件 ID', ['-I']],
    ['2 烧录', [argHex, '-M', '-OL']],
    ['3 SNAP 复位（再烧一次）', [argHex, '-M', '-OL']],
    ['4 读回校验', [argHex, '-YP', '-OL']],
  ];
  for (const [name, args] of steps) {
    log(`== ${name} ==`);
    await runIpeStep({ ipePath, args, log, spawnFn, isCancelled, onChild });
  }
  // 完成提示由 main.js 的 flash:done 统一输出，避免重复一行
  return true;
}

/** 只读器件 ID，用于在界面上「测试连接」。 */
async function testSnapConnection(opts) {
  const out = await runIpeStep({ ...opts, args: ['-I'] });
  const m = out.match(/Device\s*Id\s*[:=]?\s*(0x[0-9a-fA-F]+|\d+)/i);
  const deviceId = m ? m[1] : null;
  const val = deviceId === null ? NaN
    : (deviceId.toLowerCase().startsWith('0x') ? parseInt(deviceId, 16) : Number(deviceId));
  return { ok: val === 0x7100, deviceId, expected: EXPECTED_DEVICE_ID };
}

module.exports = {
  DEVICE, EXPECTED_DEVICE_ID, IPE_DOWNLOAD_URL,
  versionCompare, discoverIpe, runIpeStep, runSnapFlash, testSnapConnection,
};
