'use strict';

// A small per-user Windows service shared by the PyCharm and VS Code plugins.
// The DSH launch token deliberately stays in this process' memory.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const HOST = '127.0.0.1';
const PORT = 3081;
const DSH_HOST = '127.0.0.1';
const DSH_PORT = 3080;
const START_TIMEOUT_MS = 60000;
const MAX_BODY_BYTES = 32768;
const TOKEN_RE = /^[A-Za-z0-9_.-]{16,}$/;
const SHELL_META_RE = /[\r\n;&|<>^`$%]/;
const DSH_STOP_TIMEOUT_MS = 8000;

function managerHome(env = process.env) {
  const root = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(root, 'DeepSeekHarness', 'shared-manager');
}

function loadOrCreateKey(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'manager.key');
  try {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const key = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('共享管理器密钥文件格式无效');
  return key;
}

function authorized(req, key) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(String(req.headers.authorization || ''));
  if (!match) return false;
  const supplied = Buffer.from(match[1], 'hex');
  const expected = Buffer.from(key, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function parseDshUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' || url.hostname !== DSH_HOST || url.port !== String(DSH_PORT)
      || (url.pathname !== '' && url.pathname !== '/') || url.username || url.password || url.hash) return null;
  const tokens = url.searchParams.getAll('token');
  if (tokens.length === 0 && !url.search) return `${url.origin}/`;
  if (tokens.length !== 1 || !TOKEN_RE.test(tokens[0])) return null;
  return `${url.origin}/?token=${encodeURIComponent(tokens[0])}`;
}

function normalizeLaunchRequest(body) {
  const command = typeof body.command === 'string' && body.command.trim() ? body.command.trim() : 'dsh';
  const prefix = Array.isArray(body.prefix) && body.prefix.every((item) => typeof item === 'string') ? body.prefix : [];
  const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd();
  if (SHELL_META_RE.test(command) || prefix.some((item) => SHELL_META_RE.test(item))) {
    throw new Error('DSH 命令参数含不允许的 shell 字符');
  }
  return { command, prefix, cwd };
}

function shellCommandText(command) {
  if (process.platform !== 'win32') return command;
  return /\s/.test(command) && !(command.startsWith('"') && command.endsWith('"')) ? `"${command}"` : command;
}

function isDshCliListener(listener) {
  if (!listener || !Number.isInteger(Number(listener.pid)) || Number(listener.pid) <= 0) return false;
  if (String(listener.name || '').toLowerCase() !== 'node.exe') return false;
  const args = splitWindowsCommandLine(String(listener.commandLine || ''));
  if (args.length !== 8 || path.win32.basename(args[0]).toLowerCase() !== 'node.exe') return false;
  const entryPoint = path.win32.normalize(args[1]).toLowerCase();
  return entryPoint.endsWith('\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js')
    && args[2].toLowerCase() === 'web'
    && args[3] === '--host' && args[4] === DSH_HOST
    && args[5] === '--port' && args[6] === String(DSH_PORT)
    && args[7] === '--no-open';
}

function splitWindowsCommandLine(commandLine) {
  const args = [];
  let value = '';
  let inQuotes = false;
  let tokenStarted = false;
  let backslashes = 0;
  for (const character of commandLine) {
    if (character === '\\') { backslashes += 1; continue; }
    if (character === '"') {
      value += '\\'.repeat(Math.floor(backslashes / 2));
      if (backslashes % 2) value += '"';
      else inQuotes = !inQuotes;
      backslashes = 0;
      tokenStarted = true;
      continue;
    }
    value += '\\'.repeat(backslashes);
    backslashes = 0;
    if (/\s/.test(character) && !inQuotes) {
      if (tokenStarted) { args.push(value); value = ''; tokenStarted = false; }
      continue;
    }
    value += character;
    tokenStarted = true;
  }
  value += '\\'.repeat(backslashes);
  if (tokenStarted) args.push(value);
  return args;
}

function sameDshProcessSnapshot(expected, current) {
  if (!current || !isDshCliListener(current)) return false;
  if (Number(expected.pid) !== Number(current.pid)) return false;
  if (!expected.creationDate || expected.creationDate !== current.creationDate) return false;
  if (!expected.executablePath || !current.executablePath) return false;
  if (path.win32.normalize(expected.executablePath).toLowerCase()
      !== path.win32.normalize(current.executablePath).toLowerCase()) return false;
  return expected.commandLine === current.commandLine;
}

async function findWindowsDshPortListeners() {
  if (process.platform !== 'win32') return [];
  const script = [
    "$owners = @(Get-NetTCPConnection -State Listen -LocalPort 3080 -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique)",
    "$items = foreach ($ownerPid in $owners) {",
    "  $owner = Get-CimInstance -ClassName Win32_Process -Filter \"ProcessId=$ownerPid\" -ErrorAction Stop",
    "  $creationDate = ''; if ($owner.CreationDate) { $creationDate = $owner.CreationDate.ToUniversalTime().ToString('o') }",
    "  [pscustomobject]@{ pid=[int]$ownerPid; name=[string]$owner.Name; executablePath=[string]$owner.ExecutablePath; creationDate=$creationDate; commandLine=[string]$owner.CommandLine }",
    "}",
    "ConvertTo-Json -InputObject @($items) -Compress"
  ].join('; ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024
  });
  const output = stdout.trim();
  if (!output || output === 'null') return [];
  const parsed = JSON.parse(output);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((item) => ({
    pid: Number(item.pid), name: item.name, executablePath: item.executablePath,
    creationDate: item.creationDate, commandLine: item.commandLine
  }));
}

async function getWindowsDshProcessInfo(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return null;
  const script = [
    `$owner = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction Stop`,
    "$items = foreach ($process in @($owner)) {",
    "  $creationDate = ''; if ($process.CreationDate) { $creationDate = $process.CreationDate.ToUniversalTime().ToString('o') }",
    "  [pscustomobject]@{ pid=[int]$process.ProcessId; name=[string]$process.Name; executablePath=[string]$process.ExecutablePath; creationDate=$creationDate; commandLine=[string]$process.CommandLine }",
    "}",
    "ConvertTo-Json -InputObject @($items) -Compress"
  ].join('; ');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024
  });
  const output = stdout.trim();
  if (!output || output === 'null') return null;
  const parsed = JSON.parse(output);
  const item = (Array.isArray(parsed) ? parsed : [parsed])[0];
  return item ? {
    pid: Number(item.pid), name: item.name, executablePath: item.executablePath,
    creationDate: item.creationDate, commandLine: item.commandLine
  } : null;
}

async function killWindowsDshProcess(listener) {
  if (process.platform !== 'win32') throw new Error('当前系统不支持安全接管 DSH 进程');
  const encode = (value) => Buffer.from(String(value), 'utf8').toString('base64');
  const script = [
    `$pidValue=${Number(listener.pid)}`,
    `$expectedCreation=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(listener.creationDate)}'))`,
    `$expectedPath=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(listener.executablePath)}'))`,
    `$expectedCommandLine=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(listener.commandLine)}'))`,
    "$process = [System.Diagnostics.Process]::GetProcessById($pidValue)",
    "$owner = Get-CimInstance -ClassName Win32_Process -Filter \"ProcessId=$pidValue\" -ErrorAction Stop",
    "$currentCreation = $owner.CreationDate.ToUniversalTime().ToString('o')",
    "if ($currentCreation -cne $expectedCreation -or $process.MainModule.FileName -ine $expectedPath -or $owner.CommandLine -cne $expectedCommandLine -or $owner.Name -ine 'node.exe') { throw 'DSH process identity changed' }",
    "$process.Kill()",
    "$process.WaitForExit(5000) | Out-Null",
    "$process.Dispose()"
  ].join('; ');
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024
  });
}

function createManager(options = {}) {
  const key = options.key || crypto.randomBytes(32).toString('hex');
  const listenHost = options.host || HOST;
  const listenPort = options.port === undefined ? PORT : options.port;
  const spawnProcess = options.spawn || spawn;
  const timeoutMs = options.startTimeoutMs || START_TIMEOUT_MS;
  const findDshListeners = options.findDshListeners || findWindowsDshPortListeners;
  const getDshProcessInfo = options.getDshProcessInfo || getWindowsDshProcessInfo;
  const killDshProcess = options.killDshProcess || killWindowsDshProcess;
  let child = null;
  let tokenUrl = null;
  let startPromise = null;
  let operationQueue = Promise.resolve();
  let lastError = '';

  function serialize(action) {
    const operation = operationQueue.then(action, action);
    operationQueue = operation.catch(() => {});
    return operation;
  }

  function stopChild() {
    const current = child;
    child = null;
    tokenUrl = null;
    if (!current) return Promise.resolve();
    if (typeof options.killChild === 'function') return options.killChild(current);
    if (process.platform === 'win32' && current.pid) {
      return new Promise((resolve) => {
        const killer = spawnProcess('taskkill.exe', ['/pid', String(current.pid), '/t', '/f'], {
          windowsHide: true, stdio: 'ignore'
        });
        killer.once('error', () => { try { current.kill(); } catch {} resolve(); });
        killer.once('exit', () => resolve());
      });
    }
    try { current.kill('SIGTERM'); } catch {}
    return Promise.resolve();
  }

  async function prepareDshPort(takeOver) {
    let listeners;
    try {
      listeners = await findDshListeners();
      if (!Array.isArray(listeners)) throw new Error('invalid listener list');
    } catch {
      throw new Error('无法确认 3080 端口占用情况，为安全起见没有结束任何进程');
    }
    if (listeners.length === 0) return;

    if (listeners.some((listener) => !isDshCliListener(listener))) {
      throw new Error('3080 端口已被其他程序占用，未结束该进程');
    }
    if (!takeOver) {
      throw new Error('3080 端口已有未由共享管理器接管的 DSH，请点击“启动/重启 DSH”');
    }

    try {
      for (const listener of listeners) {
        const current = await getDshProcessInfo(listener.pid);
        if (!sameDshProcessSnapshot(listener, current)) throw new Error('DSH process identity changed');
        await killDshProcess(current);
      }
    } catch {
      throw new Error('无法停止已确认的 DSH 进程，未启动新的 DSH');
    }

    const deadline = Date.now() + DSH_STOP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      let remaining;
      try { remaining = await findDshListeners(); }
      catch { throw new Error('无法确认 DSH 是否已停止，未启动新的 DSH'); }
      if (!Array.isArray(remaining)) throw new Error('无法确认 DSH 是否已停止，未启动新的 DSH');
      if (remaining.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('停止 DSH 后 3080 端口仍被占用，未启动新的 DSH');
  }

  function ensureDsh(request) {
    if (tokenUrl) return Promise.resolve(tokenUrl);
    if (startPromise) return startPromise;
    startPromise = new Promise((resolve, reject) => {
      let launch;
      try { launch = normalizeLaunchRequest(request || {}); }
      catch (error) { reject(error); return; }
      const args = [...launch.prefix, 'web', '--host', DSH_HOST, '--port', String(DSH_PORT), '--no-open'];
      let settled = false;
      let buffer = '';
      let timer = null;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) { lastError = error.message; reject(error); }
        else { tokenUrl = result; lastError = ''; resolve(result); }
      };
      let processRef;
      try {
        processRef = spawnProcess(shellCommandText(launch.command), args, {
          cwd: managerHome(),
          shell: process.platform === 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (error) {
        finish(new Error(`启动 DSH 失败：${error.message}`));
        return;
      }
      child = processRef;
      timer = setTimeout(() => {
        finish(new Error('等待 DSH 完成启动超时'));
        stopChild();
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const onStdout = (chunk) => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '').replace(/\x1b\[[0-9;]*m/g, '');
          buffer = buffer.slice(newline + 1);
          const match = /dsh web:\s*(https?:\/\/\S+)/i.exec(line);
          if (!match) continue;
          const safeUrl = parseDshUrl(match[1]);
          if (!safeUrl) finish(new Error('DSH 返回的启动地址不是本机 3080 地址'));
          else finish(null, safeUrl);
        }
      };
      if (processRef.stdout) processRef.stdout.on('data', onStdout);
      // Keep only a short in-memory, redacted hint; never persist command output.
      if (processRef.stderr) processRef.stderr.on('data', (chunk) => {
        lastError = chunk.toString('utf8').replace(/token=[^\s&]+/gi, 'token=[redacted]').slice(-400);
      });
      processRef.once('error', (error) => finish(new Error(`启动 DSH 失败：${error.message}`)));
      processRef.once('exit', (code) => {
        if (child === processRef) child = null;
        if (!settled) finish(new Error(`DSH 启动后退出（退出码 ${code ?? '未知'}）${lastError ? `：${lastError}` : ''}`));
        else { tokenUrl = null; }
      });
    }).finally(() => { startPromise = null; });
    return startPromise;
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new Error('请求内容过大');
      chunks.push(chunk);
    }
    if (size === 0) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('请求不是有效 JSON'); }
  }

  function send(res, status, value) {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
    if (!['POST'].includes(req.method) || !['/v1/session', '/v1/restart', '/v1/status'].includes(req.url)) {
      return send(res, 404, { error: 'not found' });
    }
    if (!authorized(req, key)) return send(res, 401, { error: 'unauthorized' });
    if (req.url === '/v1/status') return send(res, 200, { dshRunning: !!child, authenticated: !!tokenUrl });
    try {
      const body = await readBody(req);
      const url = await serialize(async () => {
        const restart = req.url === '/v1/restart';
        if (restart) await stopChild();
        if (!child && !tokenUrl) await prepareDshPort(restart);
        return ensureDsh(body);
      });
      send(res, 200, { url, shared: true });
    } catch (error) {
      send(res, 503, { error: error && error.message ? error.message : 'DSH 启动失败' });
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, listenHost, () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    }),
    close: async () => {
      await stopChild();
      if (!server.listening) return;
      await new Promise((resolve) => server.close(resolve));
    },
    getState: () => ({ dshRunning: !!child, authenticated: !!tokenUrl })
  };
}

async function runAsService() {
  const home = managerHome();
  const key = loadOrCreateKey(home);
  const manager = createManager({ key });
  try { await manager.listen(); }
  catch (error) {
    if (error.code === 'EADDRINUSE') return; // Another IDE already owns the singleton.
    throw error;
  }
  const shutdown = () => manager.close().finally(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.resume();
}

if (require.main === module) {
  runAsService().catch((error) => {
    // Do not print DSH output or auth URLs here.
    process.stderr.write(`DSH shared manager failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { createManager, managerHome, loadOrCreateKey, parseDshUrl, normalizeLaunchRequest, HOST, PORT, DSH_PORT };
