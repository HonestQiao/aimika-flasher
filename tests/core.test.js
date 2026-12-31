'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('node:events');

const { loadIntelHex, buildSectors, analyzeHex, serialValidationError, RESERVED_SECTORS } = require('../src/core/hex');
const { crc16, frame, SYNC, ACK, CMD_PROG, CMD_JUMP, SerialFlasher, CancelledError } = require('../src/core/protocol');
const { discoverIpe, runSnapFlash, testSnapConnection, versionCompare } = require('../src/core/snap');
const { loadSettings, saveSettings } = require('../src/core/settings');

const ROOT = path.resolve(__dirname, '../..');
const APP_HEX = path.join(ROOT, 'firmware/firmware/aimika_bridge_v1.2.0_app.hex');
const SNAP_HEX = path.join(ROOT, 'firmware/firmware/aimika_bridge_v1.2.0.hex');

function hexLine(addr, rtype, data) {
  const body = Buffer.concat([
    Buffer.from([data.length, (addr >> 8) & 0xFF, addr & 0xFF, rtype]),
    Buffer.from(data),
  ]);
  const sum = (-body.reduce((a, b) => a + b, 0)) & 0xFF;
  return ':' + body.toString('hex').toUpperCase() + sum.toString(16).toUpperCase().padStart(2, '0');
}

test('CRC16-CCITT 与 Python flash_app.py 一致', () => {
  assert.equal(crc16(Buffer.alloc(0)), 0xFFFF);
  assert.equal(crc16(Buffer.from('123456789')), 0x29B1);
  assert.equal(frame(CMD_PROG, 0x0800, Buffer.from([0xAA])).toString('hex'), '0101000008000001aa5351');
  assert.equal(SYNC.toString('hex'), '55aa424c4452219a');
  assert.equal(ACK, 0x06);
  assert.equal(CMD_JUMP, 0x03);
  assert.equal(RESERVED_SECTORS.size, 6);
});

test('Intel HEX 解析与保留区跳过（type 00/02/04/01）', () => {
  const lines = [
    hexLine(0x0800, 0x00, [0x11, 0x22]),
    hexLine(0x1000, 0x00, [0xAA]),
    hexLine(0x1600, 0x00, [0x33]),
    hexLine(0x0000, 0x04, [0x00, 0x02]),
    hexLine(0x0000, 0x00, [0x44]),
    hexLine(0x0000, 0x01, []),
  ].join('\n');
  const mem = loadIntelHex(lines);
  assert.equal(mem.get(0x0800), 0x11);
  assert.equal(mem.get(0x0801), 0x22);
  assert.equal(mem.get(0x1000), 0xAA);
  assert.equal(mem.get(0x1600), 0x33);
  assert.equal(mem.get(0x20000), 0x44);
  const { sectors, bootBytes, reservedBytes } = buildSectors(mem);
  assert.deepEqual(sectors.map((s) => s.addr), [0x0800, 0x1600]);
  assert.equal(sectors[0].data[0], 0x11);
  assert.equal(sectors[0].data[2], 0xFF);
  assert.equal(bootBytes, 0);
  assert.equal(reservedBytes, 1);
});

test('分析真实固件 hex：串口版 0x0800 起、SNAP 版含引导块', () => {
  const app = analyzeHex(APP_HEX);
  assert.equal(app.md5, '81d04a0d4c558854123d70059ddf85a8');
  assert.ok(app.minAddr >= 0x0800);
  assert.ok(app.sectorCount > 50);
  assert.equal(app.bootBytes, 0);
  assert.ok(app.sectors.every((s) => !RESERVED_SECTORS.has(s.addr)));

  const snap = analyzeHex(SNAP_HEX);
  assert.equal(snap.md5, '07be2618dc906fb138c5a73915be83a4');
  assert.ok(snap.bootBytes > 0);
  assert.equal(snap.minAddr, 0);
  assert.equal(snap.kind, 'snap-app');
  assert.equal(serialValidationError(snap), null);
  assert.equal(serialValidationError(app), null);
});

test('引导块 hex 可被 SNAP 解析，串口模式给出切换提示', () => {
  const blHex = path.join(ROOT, 'bootloader/firmware/aimika_bootloader_v1.0.0.hex');
  const bl = analyzeHex(blHex);
  assert.equal(bl.md5, '6fe7a22f4e4de4a563bd2bf967b80855');
  assert.equal(bl.kind, 'bootloader');
  assert.equal(bl.sectorCount, 0);
  assert.equal(bl.reservedBytes > 0, true);
  assert.equal(bl.firstSector, null);
  assert.match(serialValidationError(bl), /切换到.*SNAP/);
});

function mockFs(files, execSet = new Set()) {
  return {
    existsSync: (p) => Object.prototype.hasOwnProperty.call(files, p),
    statSync: (p) => ({
      isFile: () => true,
      mode: execSet.has(p) ? 0o755 : 0o644,
    }),
    readdirSync: (p) => files[p] || [],
  };
}

test('跨平台自动发现 IPE：设置 > 环境变量 > 最新可执行版本', () => {
  const macRoot = '/Applications/microchip/mplabx';
  const files = {
    [macRoot]: ['v5.95', 'v6.20', 'v6.05'],
    [`${macRoot}/v5.95/mplab_platform/mplab_ipe/ipecmd.sh`]: 1,
    [`${macRoot}/v6.20/mplab_platform/mplab_ipe/ipecmd.sh`]: 1,
    [`${macRoot}/v6.05/mplab_platform/mplab_ipe/ipecmd.sh`]: 1,
  };
  const env = { HOME: '/Users/test', IPE: '' };
  const fsApi = mockFs(files, new Set([`${macRoot}/v5.95/mplab_platform/mplab_ipe/ipecmd.sh`,
    `${macRoot}/v6.05/mplab_platform/mplab_ipe/ipecmd.sh`]));

  const auto = discoverIpe({ platform: 'darwin', env, fsApi });
  assert.equal(auto.source, 'auto');
  assert.equal(auto.version, 'v6.05');   // v6.20 存在但无执行权限，选最新可执行的
  assert.equal(auto.executable, true);

  const fromEnv = discoverIpe({ platform: 'darwin', env: { ...env, IPE: `${macRoot}/v5.95/mplab_platform/mplab_ipe/ipecmd.sh` }, fsApi });
  assert.equal(fromEnv.source, 'env');

  const fromSetting = discoverIpe({ platform: 'darwin', env, fsApi, settingPath: '/opt/my/ipecmd.sh' });
  assert.equal(fromSetting.source, 'setting');
  assert.equal(fromSetting.exists, false);

  const winRoot = 'C:\\Program Files\\Microchip\\MPLABX';
  const winFiles = { [winRoot]: ['v6.15'], [`${winRoot}\\v6.15\\mplab_platform\\mplab_ipe\\ipecmd.exe`]: 1 };
  const win = discoverIpe({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, fsApi: mockFs(winFiles) });
  assert.equal(win.source, 'auto');
  assert.match(win.path, /ipecmd\.exe$/);
  assert.equal(win.executable, true);

  const linuxRoot = '/opt/microchip/mplabx';
  const linuxFiles = { [linuxRoot]: ['v6.00'], [`${linuxRoot}/v6.00/mplab_platform/mplab_ipe/ipecmd.sh`]: 1 };
  const linux = discoverIpe({ platform: 'linux', env: {}, fsApi: mockFs(linuxFiles, new Set([`${linuxRoot}/v6.00/mplab_platform/mplab_ipe/ipecmd.sh`])) });
  assert.equal(linux.source, 'auto');
  assert.equal(versionCompare('v6.20', 'v6.05') > 0, true);
});

function fakeSpawn(stdoutText, rc = 0) {
  return () => {
    const child = new EventEmitter();
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(stdoutText));
      child.emit('close', rc);
    });
    return child;
  };
}

test('SNAP 四步流程参数与「未找到编程器」早停', async () => {
  const fsApi = { existsSync: () => true };
  const calls = [];
  const spawnFn = (bin, args) => {
    calls.push(args.join(' '));
    return fakeSpawn('Device Id: 0x7100\nProgramming/Verify complete\n', 0)();
  };
  const logs = [];
  await runSnapFlash({ ipePath: '/fake/ipecmd.sh', hexPath: APP_HEX, spawnFn, fsApi, log: (s) => logs.push(s) });
  assert.equal(calls.length, 4);
  assert.equal(calls[0], '-P18F27Q10 -TPSNAP -I');
  assert.equal(calls[1], `-P18F27Q10 -TPSNAP -F${APP_HEX} -M -OL`);
  assert.equal(calls[2], calls[1]);
  assert.equal(calls[3], `-P18F27Q10 -TPSNAP -F${APP_HEX} -YP -OL`);
  assert.ok(logs.some((s) => s.includes('Device Id: 0x7100')));
  assert.equal(logs.filter((s) => s.includes('SNAP 烧录完成')).length, 0);  // 由界面 flash:done 统一输出

  let stepCount = 0;
  await assert.rejects(
    () => runSnapFlash({
      ipePath: '/fake/ipecmd.sh', hexPath: APP_HEX, fsApi,
      spawnFn: (bin, args) => { stepCount++; return fakeSpawn('Programmer not found.\n', 9)(); },
    }),
    (err) => err.code === 9 && /未检测到 MPLAB SNAP/.test(err.message),
  );
  assert.equal(stepCount, 1);   // 早停，不继续后续步骤

  const ok = await testSnapConnection({ ipePath: '/fake/ipecmd.sh', spawnFn: fakeSpawn('Device Id: 0x7100\n') });
  assert.deepEqual(ok, { ok: true, deviceId: '0x7100', expected: '0x7100' });
});

test('串口 1 字节 ACK 不触发 3 秒超时，且用 drain 而非 flush', async () => {
  const ports = [];
  function FakePort() {
    const p = {
      isOpen: true,
      onData: null,
      events: [],
      on(ev, fn) { if (ev === 'data') this.onData = fn; },
      open(cb) { cb(null); },
      close(cb) { cb(null); },
      write(_buf, cb) {
        this.events.push('write');
        setTimeout(() => { if (this.onData) this.onData(Buffer.from([ACK])); cb(null); }, 1);
      },
      drain(cb) { this.events.push('drain'); cb(null); },
      flush(cb) { this.events.push('flush'); cb(null); },
    };
    ports.push(p);
    return p;
  }
  const logs = [];
  const f = new SerialFlasher({
    portPath: 'fake', SerialPort: FakePort,
    log: (s) => logs.push(s), progress: () => {},
  });
  await f.connect();
  const t0 = Date.now();
  const rep = await f.exchange(CMD_PROG, 0x0800, Buffer.alloc(256, 0xFF));
  const elapsed = Date.now() - t0;
  assert.equal(rep.toString('hex'), '06');
  assert.ok(elapsed < 500, `单字节 ACK 不应吃满 3 秒超时，实际 ${elapsed} ms`);
  assert.ok(ports[0].events.includes('drain'));
  assert.ok(!ports[0].events.includes('flush'));

  const t1 = Date.now();
  await f.flash([{ addr: 0x0800, data: Buffer.alloc(256, 0xFF) }]);
  assert.ok(Date.now() - t1 < 1000);
  assert.equal(logs.filter((s) => s.includes('Type-C 串口烧录完成')).length, 0);  // 由界面 flash:done 统一输出
  assert.ok(logs.some((s) => s.startsWith('跳转应用: 06')));
  await f.close();
});

test('等待 AN1 模式：循环发 SYNC，命中同步窗口后进入 bootloader', async () => {
  const writes = [];
  const an1At = 3;   // 第 3 次 SYNC 时用户按下 AN1
  function FakePort() {
    return {
      isOpen: true,
      onData: null,
      on(ev, fn) { if (ev === 'data') this.onData = fn; },
      open(cb) { cb(null); },
      close(cb) { cb(null); },
      write(buf, cb) {
        writes.push(Buffer.from(buf).toString('hex'));
        if (writes.length === an1At) {
          setTimeout(() => this.onData(Buffer.from('\r\naimika_bootloader v1.0.0\r\n')), 2);
        }
        if (writes.length === an1At + 1) {
          setTimeout(() => this.onData(Buffer.from([ACK])), 2);
        }
        cb(null);
      },
      drain(cb) { cb(null); },
    };
  }
  const logs = [];
  const f = new SerialFlasher({
    portPath: 'fake', SerialPort: FakePort,
    log: (s) => logs.push(s), progress: () => {},
  });
  await f.connect();
  const ok = await f.enterBootloaderByAn1(2000);
  assert.equal(ok, true);
  assert.equal(writes[0], SYNC.toString('hex'));                 // 发的是 SYNC，不是 RESET 命令
  assert.ok(writes.every((w) => w === SYNC.toString('hex')));
  assert.ok(logs.some((s) => s.includes('AN1')));
  await f.close();
});

test('等待 AN1 模式支持取消，不误判 RESET 模式', async () => {
  function FakePort() {
    return {
      isOpen: true,
      onData: null,
      on(ev, fn) { if (ev === 'data') this.onData = fn; },
      open(cb) { cb(null); },
      close(cb) { cb(null); },
      write(_b, cb) { cb(null); },
      drain(cb) { cb(null); },
    };
  }
  let cancelled = false;
  const f = new SerialFlasher({
    portPath: 'fake', SerialPort: FakePort,
    log: () => {}, progress: () => {},
    isCancelled: () => cancelled,
  });
  await f.connect();
  setTimeout(() => { cancelled = true; }, 60);
  await assert.rejects(
    () => f.flash([{ addr: 0x0800, data: Buffer.alloc(256, 0xFF) }], { waitAn1: true }),
    (err) => err instanceof CancelledError && err.code === 'CANCELLED',
  );
  await f.close();
});

test('设置文件读写', () => {
  const mem = {};
  const fsApi = {
    existsSync: (p) => p in mem,
    readFileSync: (p) => mem[p],
    writeFileSync: (p, s) => { mem[p] = s; },
    mkdirSync: () => {},
  };
  const s = saveSettings('/cfg', { ipePath: '/x/ipecmd.sh', mode: 'serial' }, fsApi);
  assert.equal(s.ipePath, '/x/ipecmd.sh');
  assert.equal(s.baud, 115200);
  assert.equal(loadSettings('/cfg', fsApi).mode, 'serial');
});
