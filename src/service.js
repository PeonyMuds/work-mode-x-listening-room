#!/usr/bin/env node
/**
 * Work Mode x Listening Room · 氛围播放器服务管理 CLI
 *
 * 用法:
 *   node src/service.js start [--port 8080] [--host 127.0.0.1]
 *   node src/service.js stop
 *   node src/service.js status
 *   node src/service.js restart [--port 8080]
 *   node src/service.js help
 *
 * 根目录的 music-cli.cmd 是同一入口的包装脚本，用法:
 *   music-cli start
 *   music-cli stop
 *   music-cli status
 *   music-cli restart
 *
 * 服务以独立后台进程运行，PID 记录在 out/server.pid，输出日志写入 out/server.log。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SERVER_ENTRY = join(ROOT, 'src', 'server.js');
const OUT_DIR = join(ROOT, 'out');
const PID_FILE = join(OUT_DIR, 'server.pid');
const LOG_FILE = join(OUT_DIR, 'server.log');

const DEFAULT_PORT = 8080;
const DEFAULT_HOST = '127.0.0.1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const args = { cmd: 'status', port: null, host: null };
  if (argv.length > 0) args.cmd = argv[0];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') {
      args.port = Number(argv[++i]);
    } else if (a === '--host') {
      args.host = argv[++i];
    } else if (a === '--help' || a === '-h') {
      args.cmd = 'help';
    }
  }
  return args;
}

function printHelp() {
  console.log(`Work Mode x Listening Room · 氛围播放器 服务管理 CLI

用法:
  node src/service.js <命令> [选项]
  music-cli <命令> [选项]          (根目录包装脚本)

命令:
  start      在后台启动服务（默认 http://localhost:8080）
  stop       停止后台服务
  status     查看服务运行状态与曲库统计
  restart    重启服务
  interactive 进入交互模式（双击 music-cli.cmd 时自动进入）
  help       显示本帮助

选项:
  -p, --port <端口>   指定端口（默认 8080，也可用环境变量 PORT）
      --host <地址>   指定监听地址（默认 127.0.0.1）

交互模式:
  直接输入 start / stop / status / restart / help，输入 exit 或 quit 退出。

文件:
  out/server.pid      服务进程 PID
  out/server.log      服务输出日志
  out/library-cache.json  情绪分析缓存`);
}

// ---------------------------------------------------------------------------
// 进程 / 端口工具
// ---------------------------------------------------------------------------

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readPidInfo() {
  if (!existsSync(PID_FILE)) return null;
  try {
    const info = JSON.parse(readFileSync(PID_FILE, 'utf8'));
    if (info && Number.isInteger(info.pid) && Number.isInteger(info.port)) return info;
  } catch {
    // 旧文件或损坏，按无效处理
  }
  return null;
}

function writePidInfo(info) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(PID_FILE, JSON.stringify(info, null, 2), 'utf8');
}

function removePidInfo() {
  rmSync(PID_FILE, { force: true });
}

function probeHost(host) {
  return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
}

function displayUrl(host, port) {
  const h = host === '0.0.0.0' || host === '::' ? 'localhost' : host === '127.0.0.1' ? 'localhost' : host;
  return `http://${h}:${port}`;
}

function probeBase(host, port) {
  return `http://${probeHost(host)}:${port}`;
}

function isPortOpen(host, port, timeout = 600) {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host: probeHost(host), port });
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePort(open);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function fetchState(base, timeoutMs = 1200) {
  try {
    const res = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function readLogSince(offset) {
  try {
    const buf = readFileSync(LOG_FILE);
    const from = Math.min(offset, buf.length);
    return buf.subarray(from).toString('utf8').trim();
  } catch {
    return '';
  }
}

async function waitForReady(base, pid, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return { ok: false, reason: 'exited' };
    const state = await fetchState(base, 1000);
    if (state) return { ok: true, state };
    await sleep(250);
  }
  return { ok: false, reason: 'timeout' };
}

async function terminate(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err && err.code === 'ESRCH') return true;
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(120);
  }

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {}
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  await sleep(300);
  return !isAlive(pid);
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

async function doStart(args) {
  const existing = readPidInfo();
  if (existing && isAlive(existing.pid)) {
    const same = !args.port || args.port === existing.port;
    if (same) {
      console.log(`服务已在运行 (PID ${existing.pid})`);
      console.log(`  地址: ${existing.url || displayUrl(existing.host, existing.port)}`);
      console.log('  如需重启请执行: music-cli restart');
      return 0;
    }
    console.error(
      `已有服务运行在端口 ${existing.port} (PID ${existing.pid})，请先执行 music-cli stop`
    );
    return 1;
  }
  if (existing) removePidInfo();

  const port = args.port ?? (Number(process.env.PORT) || DEFAULT_PORT);
  const host = args.host || process.env.HOST || DEFAULT_HOST;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`端口无效: ${args.port}`);
    return 1;
  }
  if (!existsSync(SERVER_ENTRY)) {
    console.error(`找不到服务入口: ${SERVER_ENTRY}`);
    return 1;
  }
  if (await isPortOpen(host, port)) {
    console.error(`端口 ${port} 已被其他进程占用，请更换端口: music-cli start --port <端口>`);
    return 1;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const logOffset = existsSync(LOG_FILE) ? statSync(LOG_FILE).size : 0;

  const logFd = openSync(LOG_FILE, 'a');
  let child;
  try {
    child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env, PORT: String(port), HOST: host },
    });
  } catch (err) {
    closeSync(logFd);
    console.error(`启动失败: ${err.message}`);
    return 1;
  }
  closeSync(logFd);

  if (!child.pid) {
    console.error('启动失败：未能创建服务进程');
    return 1;
  }

  const url = displayUrl(host, port);
  const base = probeBase(host, port);
  const info = {
    pid: child.pid,
    port,
    host,
    url,
    startedAt: new Date().toISOString(),
  };
  writePidInfo(info);
  child.unref();

  const ready = await waitForReady(base, child.pid);
  if (!ready.ok) {
    removePidInfo();
    if (isAlive(child.pid)) await terminate(child.pid);
    const log = readLogSince(logOffset);
    if (ready.reason === 'exited') {
      console.error('启动失败：服务进程已退出');
    } else {
      console.error('启动超时：服务未在预期时间内响应');
    }
    if (log) console.error(`--- 日志 ---\n${log}`);
    return 1;
  }

  console.log('Work Mode x Listening Room · 氛围播放器已启动');
  console.log(`  地址: ${url}`);
  console.log(`  PID:  ${child.pid}`);
  console.log(`  曲库: ${ready.state.tracks.length} 首`);
  console.log('  日志: out/server.log');
  console.log('  停止: music-cli stop');
  return 0;
}

async function doStop() {
  const info = readPidInfo();
  if (!info) {
    console.log('服务未在运行');
    return 0;
  }
  if (!isAlive(info.pid)) {
    removePidInfo();
    console.log('服务未在运行（已清理过期 PID 文件）');
    return 0;
  }

  const ok = await terminate(info.pid);
  removePidInfo();
  if (ok) {
    console.log(`服务已停止 (PID ${info.pid})`);
    return 0;
  }
  console.error(`停止失败：进程 ${info.pid} 仍在运行，请手动结束该进程`);
  return 1;
}

async function doStatus() {
  const info = readPidInfo();
  if (!info || !isAlive(info.pid)) {
    if (info) removePidInfo();
    console.log('服务未在运行');
    return 0;
  }

  const state = await fetchState(probeBase(info.host, info.port), 1500);
  console.log(`服务运行中 (PID ${info.pid})`);
  console.log(`  地址: ${info.url || displayUrl(info.host, info.port)}`);
  console.log(`  启动: ${info.startedAt || '未知'}`);
  if (state) {
    const scan = state.scanning?.active
      ? `（正在${state.scanning.kind === 'loudness' ? '补测响度' : '分析'} ${state.scanning.current || '...'}${state.scanning.queued ? `，队列 ${state.scanning.queued} 首` : ''}）`
      : '';
    const fail = state.failures?.length ? `，失败 ${state.failures.length} 首` : '';
    console.log(`  曲库: ${state.tracks.length} 首${scan}${fail}`);
    console.log(`  日志: out/server.log`);
  } else {
    console.log('  状态: 进程存活，但接口暂时无响应');
  }
  return 0;
}

function runInteractive() {
  return new Promise((resolvePromise) => {
    let finished = false;
    let rlClosed = false;
    let exiting = false;
    let processing = false;
    const queue = [];

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: 'music-cli> ',
      terminal: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    });

    const finish = () => {
      if (finished) return;
      finished = true;
      console.log();
      resolvePromise(0);
    };

    const maybeFinish = () => {
      if (rlClosed && !processing && queue.length === 0) finish();
    };

    async function handleLine(line) {
      const text = line.trim();
      if (!text) return;
      const parts = text.split(/\s+/);
      const cmd = parts[0].toLowerCase();

      if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') {
        exiting = true;
        queue.length = 0;
        rl.close();
        return;
      }
      if (cmd === 'clear' || cmd === 'cls') {
        console.clear?.();
        return;
      }
      if (cmd === 'interactive' || cmd === 'menu') {
        console.log('已在交互模式中');
        return;
      }

      const args = parseArgs([cmd, ...parts.slice(1)]);
      try {
        let code = 0;
        switch (args.cmd) {
          case 'start':
            code = await doStart(args);
            break;
          case 'stop':
            code = await doStop();
            break;
          case 'status':
            code = await doStatus();
            break;
          case 'restart':
            code = await doStop();
            if (code === 0) code = await doStart(args);
            break;
          case 'help':
          case '--help':
          case '-h':
            printHelp();
            break;
          default:
            console.log(`未知命令: ${args.cmd}`);
            console.log('可用命令: start | stop | status | restart | help | exit');
            code = 1;
            break;
        }
        if (code) console.log(`(退出码 ${code})`);
      } catch (err) {
        console.log('执行失败:', err?.message || err);
      }
    }

    async function pump() {
      if (processing) return;
      processing = true;
      while (queue.length > 0 && !exiting) {
        const line = queue.shift();
        await handleLine(line);
      }
      processing = false;
      if (!exiting && !rlClosed && !finished) rl.prompt();
      maybeFinish();
    }

    console.log('Work Mode x Listening Room · 氛围播放器交互模式：输入 start / stop / status / restart / help，输入 exit 退出。');
    rl.prompt();

    rl.on('line', (line) => {
      queue.push(line);
      void pump();
    });

    rl.on('close', () => {
      rlClosed = true;
      maybeFinish();
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  switch (args.cmd) {
    case 'start':
      return doStart(args);
    case 'stop':
      return doStop();
    case 'status':
      return doStatus();
    case 'restart': {
      const stopCode = await doStop();
      if (stopCode !== 0) return stopCode;
      return doStart(args);
    }
    case 'interactive':
    case 'menu':
      return runInteractive();
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      return 0;
    default:
      console.error(`未知命令: ${args.cmd}`);
      console.error('可用命令: start | stop | status | restart | interactive | help');
      return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    console.error('执行失败:', err?.message || err);
    process.exitCode = 1;
  });
