'use strict';

const SYNC = Buffer.from([0x55, 0xAA, 0x42, 0x4C, 0x44, 0x52, 0x21, 0x9A]);
const STX = 0x01;
const ACK = 0x06;
const NAK = 0x15;
const CMD_PROG = 0x01;
const CMD_JUMP = 0x03;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** CRC16-CCITT-FALSE：初值 FFFF，多项式 1021，与 bootloader/src/bootloader.c 一致。 */
function crc16(data) {
  let crc = 0xFFFF;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
    }
  }
  return crc;
}

/** 构造一帧：STX + CMD + A32(大端) + LEN(大端) + DATA + CRC16(大端) */
function frame(cmd, addr, data = Buffer.alloc(0)) {
  const body = Buffer.alloc(1 + 4 + 2 + data.length);
  body[0] = cmd;
  body.writeUInt32BE(addr >>> 0, 1);
  body.writeUInt16BE(data.length, 5);
  data.copy(body, 7);
  const crc = crc16(body);
  return Buffer.concat([Buffer.from([STX]), body, Buffer.from([crc >> 8, crc & 0xFF])]);
}

class CancelledError extends Error {
  constructor() {
    super('用户已取消烧录');
    this.code = 'CANCELLED';
  }
}

/**
 * 与 firmware/flash_app.py 完全兼容的 Type-C 串口烧录会话。
 * SerialPort 可注入以便单元测试；默认使用 serialport 包。
 */
class SerialFlasher {
  constructor(opts) {
    this.portPath = opts.portPath;
    this.baudRate = opts.baudRate || 115200;
    this.SerialPort = opts.SerialPort;
    this.log = opts.log || (() => {});
    this.progress = opts.progress || (() => {});
    this.isCancelled = opts.isCancelled || (() => false);
    this.port = null;
    this.rx = Buffer.alloc(0);
  }

  _checkCancel() {
    if (this.isCancelled()) throw new CancelledError();
  }

  async connect() {
    const Cls = this.SerialPort || require('serialport').SerialPort;
    this.port = new Cls({ path: this.portPath, baudRate: this.baudRate, autoOpen: false });
    this.port.on('data', (chunk) => { this.rx = Buffer.concat([this.rx, chunk]); });
    this.port.on('error', (err) => { this.log(`串口错误: ${err.message}`); });
    await new Promise((resolve, reject) => {
      this.port.open((err) => err ? reject(err) : resolve());
    });
    this.log(`已打开串口 ${this.portPath} @ ${this.baudRate}`);
  }

  async close() {
    if (!this.port) return;
    const p = this.port;
    this.port = null;
    if (p.isOpen) {
      await new Promise((resolve) => p.close(() => resolve()));
    }
  }

  async _write(buf) {
    await new Promise((resolve, reject) => {
      this.port.write(buf, (err) => err ? reject(err) : resolve());
    });
    // 与 Python 的 ser.flush() 语义一致：等待输出发完（tcdrain），
    // 不能用 serialport 的 flush()（tcflush 会丢弃刚收到的应答）。
    if (typeof this.port.drain === 'function') {
      await new Promise((resolve) => this.port.drain(() => resolve()));
    }
  }

  /** 读满 n 字节；若已收到部分响应且线路静默 50ms 则提前返回。 */
  async readExact(n, timeout = 2000) {
    const end = Date.now() + timeout;
    // 应答可能在 readExact 开始前就已进入接收缓冲，此时静默计时要立即起算
    let last = this.rx.length > 0 ? Date.now() : null;
    while (this.rx.length < n) {
      if (Date.now() >= end) break;
      const before = this.rx.length;
      await delay(5);
      // 只有「新字节到达」才重置静默计时；若缓冲里一直留着 1 字节，
      // 每轮都刷新 last 会让静默判定永远不成立，导致每次都吃满 timeout。
      if (this.rx.length > before) last = Date.now();
      else if (last !== null && Date.now() - last >= 50) break;
    }
    const out = this.rx.subarray(0, n);
    this.rx = this.rx.subarray(n);
    return Buffer.from(out);
  }

  /** 非破坏性读空接收缓冲（macOS MCP2221 不能用 reset_input_buffer）。 */
  async drain(timeout = 20) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (!this.rx.length) {
        await delay(3);
        if (!this.rx.length) break;
      }
      this.rx = Buffer.alloc(0);
    }
  }

  async enterBootloader() {
    await this.drain();
    await this._write(Buffer.from('RESET\r\n'));
    await delay(40);
    await this.drain();
    for (let i = 0; i < 12; i++) {
      this._checkCancel();
      await this._write(SYNC);
      const b = await this.readExact(1, 22);
      if (b.length === 1 && b[0] === ACK) return true;
    }
    return false;
  }

  /**
   * 等待用户按 AN1 硬件复位键进入引导块：周期性发送 SYNC 序列，
   * 在接收缓冲中查找 ACK(0x06)。引导块复位后只开放 250ms 同步窗口，
   * 循环发送可保证用户按下后窗口内必命中；命中后引导块即回 ACK 并驻留命令模式。
   */
  async enterBootloaderByAn1(timeoutMs = 60000) {
    this.log('请按一下板子上的 AN1 复位键（等待中…）');
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      this._checkCancel();
      // 丢弃上一轮的应用残余输出，避免历史字节里的 0x06 误判
      this.rx = Buffer.alloc(0);
      await this._write(SYNC);
      await delay(25);
      if (this.rx.indexOf(ACK) >= 0) {
        this.rx = Buffer.alloc(0);
        await this.drain();
        return true;
      }
    }
    return false;
  }

  async exchange(cmd, addr, data = Buffer.alloc(0)) {
    await this.drain();
    await this._write(frame(cmd, addr, data));
    const rep = await this.readExact(2, 3000);
    await delay(30);
    return rep;
  }

  async flash(sectors, opts = {}) {
    if (opts.waitAn1) {
      if (!await this.enterBootloaderByAn1()) {
        throw new Error('等待按 AN1 超时：请确认板子已连接、SW2 拨到上位 UART、bootloader 已烧入');
      }
      this.log('已检测到 AN1 复位，进入 bootloader，开始逐扇区烧录');
    } else {
      this.log('发送 RESET 并与引导块握手...');
      if (!await this.enterBootloader()) {
        throw new Error('进入 bootloader 失败：检查板子是否连接、bootloader 是否已烧入、SW2 是否拨到上位 UART');
      }
      this.log('已进入 bootloader，开始逐扇区烧录');
    }

    const total = sectors.length;
    for (let idx = 0; idx < total; idx++) {
      this._checkCancel();
      const { addr, data } = sectors[idx];
      let ok = false;
      let lastRep = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        const rep = await this.exchange(CMD_PROG, addr, data);
        if (rep.length === 1 && rep[0] === ACK) { ok = true; break; }
        lastRep = rep.toString('hex');
        this.log(`  扇区 0x${addr.toString(16).toUpperCase().padStart(4, '0')} 第 ${attempt} 次失败: ${lastRep || '(无应答)'}`);
        await delay(50);
      }
      if (!ok) {
        throw new Error(`烧录失败于扇区 0x${addr.toString(16).toUpperCase().padStart(4, '0')}（${lastRep || '无应答'}）`);
      }
      this.progress({ current: idx + 1, total, addr });
      if ((idx + 1) % 32 === 0 || idx + 1 === total) {
        this.log(`  进度 ${idx + 1}/${total} (0x${addr.toString(16).toUpperCase().padStart(4, '0')})`);
      }
    }

    const rep = await this.exchange(CMD_JUMP, 0);
    this.log(`跳转应用: ${rep.toString('hex')}`);
    // 完成提示由 main.js 的 flash:done 统一输出，避免重复一行
  }
}

module.exports = {
  SYNC, STX, ACK, NAK, CMD_PROG, CMD_JUMP,
  crc16, frame, SerialFlasher, CancelledError,
};
