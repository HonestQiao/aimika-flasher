'use strict';

const fs = require('fs');
const crypto = require('crypto');

const APP_START = 0x0800;
const APP_END = 0x01FFFF;
const SECTOR = 256;
const RESERVED_FIRST = 0x1000;
const RESERVED_LAST = 0x15FF;
const RESERVED_SECTORS = new Set();
for (let a = RESERVED_FIRST; a <= RESERVED_LAST; a += SECTOR) {
  RESERVED_SECTORS.add(a);
}

/**
 * 解析 Intel HEX（type 00/02/04，遇 01 停止），返回 {地址: 字节值}。
 * 与 firmware/flash_app.py 的 load_intel_hex 行为一致。
 */
function loadIntelHex(text) {
  const mem = new Map();
  let base = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith(':')) continue;
    if (line.length < 11 || line.length % 2 !== 1) {
      throw new Error(`HEX 第 ${i + 1} 行格式错误`);
    }
    const count = parseInt(line.slice(1, 3), 16);
    const addr = parseInt(line.slice(3, 7), 16);
    const rtype = parseInt(line.slice(7, 9), 16);
    const hexData = line.slice(9, 9 + count * 2);
    if (hexData.length !== count * 2 || !/^[0-9a-fA-F]*$/.test(hexData)) {
      throw new Error(`HEX 第 ${i + 1} 行数据长度或字符非法`);
    }
    const data = Buffer.from(hexData, 'hex');
    if (rtype === 0x00) {
      for (let k = 0; k < data.length; k++) mem.set(base + addr + k, data[k]);
    } else if (rtype === 0x02) {
      base = data.readUInt16BE(0) << 4;
    } else if (rtype === 0x04) {
      base = data.readUInt16BE(0) << 16;
    } else if (rtype === 0x01) {
      break;
    }
  }
  return mem;
}

/** 列出应用区（0x0800-0x01FFFF）所有非空扇区，自动跳过保留区 0x1000-0x15FF。 */
function buildSectors(mem) {
  const sectors = new Map();
  let bootBytes = 0;
  let reservedBytes = 0;
  for (const [addr, val] of mem) {
    if (addr < APP_START) { bootBytes++; continue; }
    if (addr > APP_END) continue;
    const s = addr & ~0xFF;
    if (RESERVED_SECTORS.has(s)) { reservedBytes++; continue; }
    if (!sectors.has(s)) sectors.set(s, Buffer.alloc(SECTOR, 0xFF));
    sectors.get(s)[addr - s] = val;
  }
  return {
    sectors: [...sectors.entries()].sort((a, b) => a[0] - b[0])
      .map(([addr, data]) => ({ addr, data })),
    bootBytes,
    reservedBytes,
  };
}

/** 判断 hex 类型：bootloader / snap-app / app / empty。SNAP 可烧任意类型，串口仅烧 app。 */
function classifyHex(info) {
  if (info.reservedBytes > 0 && info.sectorCount === 0) return 'bootloader';
  if (info.bootBytes > 0) return 'snap-app';
  if (info.sectorCount > 0) return 'app';
  return 'empty';
}

/** 串口模式预检：返回错误提示，或 null 表示可烧录。 */
function serialValidationError(info) {
  if (info.kind === 'bootloader') {
    return '这是 bootloader 引导块 hex（程序位于 0x1000-0x15FF 保留区），请切换到「MPLAB SNAP 烧录」；串口模式仅支持应用 hex。';
  }
  if (!info.sectorCount) {
    return 'HEX 中没有应用区（0x0800-0x01FFFF）数据；串口烧录需要 -mcodeoffset=0x800 编译的应用 hex。';
  }
  return null;
}

/** 读取并校验 hex 文件，返回展示信息与扇区列表（不做「必须含应用区」的限制）。 */
function analyzeHex(filePath) {
  const buf = fs.readFileSync(filePath);
  const md5 = crypto.createHash('md5').update(buf).digest('hex');
  const mem = loadIntelHex(buf.toString('ascii'));
  if (!mem.size) throw new Error('HEX 文件中没有可烧录数据');
  const { sectors, bootBytes, reservedBytes } = buildSectors(mem);
  let minAddr = Infinity;
  let maxAddr = -1;
  for (const a of mem.keys()) {
    if (a < minAddr) minAddr = a;
    if (a > maxAddr) maxAddr = a;
  }
  const info = {
    path: filePath,
    name: require('path').basename(filePath),
    md5,
    byteCount: mem.size,
    minAddr,
    maxAddr,
    firstSector: sectors.length ? sectors[0].addr : null,
    lastSector: sectors.length ? sectors[sectors.length - 1].addr : null,
    sectorCount: sectors.length,
    bootBytes,
    reservedBytes,
    reservedSectors: [...RESERVED_SECTORS],
    sectors,
  };
  info.kind = classifyHex(info);
  return info;
}

module.exports = {
  APP_START, APP_END, SECTOR, RESERVED_FIRST, RESERVED_LAST, RESERVED_SECTORS,
  loadIntelHex, buildSectors, classifyHex, serialValidationError, analyzeHex,
};
