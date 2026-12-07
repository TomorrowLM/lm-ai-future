'use strict';

// A small per-user Windows service shared by the PyCharm and VS Code plugins.
// The DSH launch token deliberately stays in this process' memory.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const HOST = '127.0.0.1';
const PORT = 3081;
const DSH_HOST = '127.0.0.1';
const DSH_PORT = 3080;
const START_TIMEOUT_MS = 60000;
const MAX_BODY_BYTES = 32768;
const TOKEN_RE = /^[A-Za-z0-9_.-]{16,}$/;
const SHELL_META_RE = /[\r\n;&|<>^`$%]/;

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

function createManager(options = {}) {
  const key = options.key || crypto.randomBytes(32).toString('hex');
  const listenHost = options.host || HOST;
  const listenPort = options.port === undefined ? PORT : options.port;
  const spawnProcess = options.spawn || spawn;
  const timeoutMs = options.startTimeoutMs || START_TIMEOUT_MS;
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
        if (req.url === '/v1/restart') await stopChild();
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
