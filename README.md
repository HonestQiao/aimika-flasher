# aimika-flasher

> 让AI米卡成为AI时代第一快全功能的小小开发板

基于 **Electron** 的图形化烧录工具，支持 **Windows / Linux / macOS**，同时兼容 **MPLAB SNAP 编程器** 与 **Type-C 串口（bootloader）** 两种烧录方式。

- 版本：**v1.0.1**
- 适用芯片：CN2710 / PIC18F27Q10
- 开源协议：MIT（见 [LICENSE](LICENSE)）

## 一、功能特性

- **双模式**：MPLAB SNAP 整片烧录（引导块、SNAP 版应用）与 Type-C 串口应用更新（配合 aimika-bootloader）。
- **SNAP 工具自动发现**：跨平台自动定位 MPLAB X IPE 的 `ipecmd.sh` / `ipecmd.exe`（取最新版本）；找不到时允许手动设置路径，并给出下载引导与「测试连接」功能。
- **hex 预检**：解析 Intel HEX，显示 md5、字节数、应用扇区数、地址范围；SNAP 模式接受任意有效 hex（含 `aimika_bootloader` 引导块），串口模式仅接受应用 hex 并自动跳过保留扇区 `0x1000–0x15FF`，选错时明确提示切换模式。
- **实时日志与进度**：完整显示每一步输出，支持取消；SNAP 未插编程器时第一步即早停（不连报四次错误）。
- **配置记忆**：IPE 路径、hex 路径、串口、波特率、模式保存在系统 userData 目录，下次打开自动恢复。
- **跨平台打包**：electron-builder 一键产出 Windows（NSIS / portable）、macOS（dmg / zip）、Linux（AppImage / deb）。

## 二、快速开始

需要 Node.js 18+（推荐 20+）：

```bash
npm install
npm start          # 启动图形界面
npm test           # 运行核心逻辑单元测试（10 项，无需硬件）
```

打包当前平台：

```bash
npm run dist       # 输出到 dist/
npm run dist:win   # Windows（NSIS + portable）
npm run dist:mac   # macOS（dmg + zip，x64 / arm64）
npm run dist:linux # Linux（AppImage + deb）
```

> 跨平台打包通常需要在对应操作系统上执行（或在 CI 中运行），以生成各平台原生安装包。

## 三、SNAP 烧录

### 3.1 自动寻找烧录工具

启动时按以下优先级定位 MPLAB X IPE 命令行工具：

1. 用户在界面中手动设置的 `ipecmd` 路径（持久化保存）；
2. 环境变量 `IPE`；
3. 平台默认安装目录（按版本号倒序，优先最新**可执行**的版本）：

| 平台 | 默认搜索目录 | 工具名 |
| --- | --- | --- |
| macOS | `/Applications/microchip/mplabx/v*/mplab_platform/mplab_ipe/` | `ipecmd.sh` |
| Windows | `%ProgramFiles%\Microchip\MPLABX\v*\mplab_platform\mplab_ipe\`（含 x86、LOCALAPPDATA） | `ipecmd.exe` |
| Linux | `/opt/microchip/mplabx/v*/...`、`/usr/local/microchip/mplabx/v*/...`、`~/microchip/mplabx/v*/...` | `ipecmd.sh` |

若未找到，界面会明确提示并给出三个入口：**「浏览…」手动指定路径**、**「自动检测」重新扫描**、**「下载 MPLAB X IPE」打开官方页面**。若找到文件但没有执行权限（macOS / Linux），会提示 `chmod +x`。点击「测试连接」可读取器件 ID，正常应为 `0x7100`（PIC18F27Q10）。

### 3.2 烧录流程

与 `firmware/flash.sh`、`bootloader/flash.sh` 完全一致：

```text
1 读器件 ID（-I）
2 烧录（-F<hex> -M -OL）
3 SNAP 复位：再烧一次（-F<hex> -M -OL）
4 读回校验（-F<hex> -YP -OL）
```

任一步失败即中止；输出含 `Programmer not found` 时第一步就早停并提示检查 SNAP 的 USB 连接/驱动。板子须经 Type-C 供电（SNAP 不供电）。

## 四、Type-C 串口烧录

前置条件：已用 SNAP 烧入 `aimika-bootloader v1.0.0`（`WRTB=ON`），SW2 拨到上位 UART，Type-C 供电并连接电脑。

协议与 `firmware/flash_app.py` 兼容。进入烧录模式支持两种方式：

- **等待按 AN1 复位键（默认勾选）**：点击「开始烧录」后提示按一下板子上的 AN1 复位键，并循环发送 8 字节同步序列 `55 AA 42 4C 44 52 21 9A`；板子复位进入引导块后会在 250 ms 窗口内应答 ACK，工具自动检测到并开始烧录。适用于不确定应用是否实现 `RESET` 命令的情况，无需软件复位即可进入引导块；应用未实现 `RESET` 命令也可正常烧录。
- **应用 `RESET` 命令（取消勾选）**：工具发送 `RESET\r\n` 让应用软件复位，再在 250 ms 窗口内发送同步序列 `55 AA 42 4C 44 52 21 9A`；仅在应用已明确实现 `RESET` 命令时可用。

其余协议细节：

- 帧格式 `STX(01) CMD A32(4) LEN(2) DATA CRC16(2)`，CRC16-CCITT-FALSE；
- 逐扇区 256 字节 `PROGRAM_SECTOR(01)`，自动跳过保留区 `0x1000–0x15FF`，最多重试 3 次；
- 完成后发 `JUMP_APP(03)` 跳转到 `0x0800` 运行应用。

串口列表会自动标记疑似米卡设备（MCP2221 / USB 串口），也支持手动选择与刷新。

## 五、目录结构

| 路径 | 说明 |
| --- | --- |
| `src/main.js` | Electron 主进程：窗口、IPC、设置、烧录调度 |
| `src/preload.js` | 安全桥接（`contextIsolation`） |
| `src/core/hex.js` | Intel HEX 解析、扇区构建、md5 |
| `src/core/protocol.js` | 串口 bootloader 协议（CRC16、帧、烧录会话） |
| `src/core/snap.js` | IPE 跨平台自动发现与四步 SNAP 烧录 |
| `src/core/settings.js` | 用户设置读写 |
| `src/ui/` | 渲染进程界面（HTML / CSS / JS） |
| `tests/core.test.js` | 核心逻辑单元测试 |

## 相关链接

### aimika-bootloader 仓库

- GitHub：<https://github.com/HonestQiao/aimika-bootloader>
- Gitee：<https://gitee.com/honestqiao/aimika-bootloader>
- 说明：通用引导块 v1.0.0，SNAP 首次烧录后即可用 Type-C 串口更新应用

### aimika_bridge-firmware 仓库

- GitHub：<https://github.com/HonestQiao/aimika_bridge-firmware>
- Gitee：<https://gitee.com/honestqiao/aimika_bridge-firmware>
- 说明：固件 v1.2.0，含 SNAP 版与串口版 hex、命令行烧录脚本

### aimika_bridge-sdk 仓库

- GitHub：<https://github.com/HonestQiao/aimika_bridge-sdk>
- Gitee：<https://gitee.com/honestqiao/aimika_bridge-sdk>
- 说明：Python SDK 与命令行工具，当前版本 1.2.0

### aimika_bridge-docs 仓库

- GitHub：<https://github.com/HonestQiao/aimika_bridge-docs>
- Gitee：<https://gitee.com/honestqiao/aimika_bridge-docs>
- 说明：19 篇使用文档与配套示例，入口 `README.md`

### aimika-flasher 仓库（本仓库）

- GitHub：<https://github.com/HonestQiao/aimika-flasher>
- Gitee：<https://gitee.com/honestqiao/aimika-flasher>
- 说明：Electron 图形化烧录工具 v1.0.1，支持 Windows / macOS / Linux，兼容 MPLAB SNAP 与 Type-C 串口烧录

### 其他资料

- 实践分享帖：<https://forum.eepw.com.cn/thread/402951/1>
