'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { createManager, parseDshUrl, normalizeLaunchRequest } = require('../shared-manager');

function fakeDshSpawner(tokens) {
  let starts = 0;
  const children = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 10000 + starts;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.command = command;
    child.args = args;
    child.spawnOptions = options;
    children.push(child);
    const token = tokens[starts++];
    setImmediate(() => child.stdout.write(`dsh web: http://127.0.0.1:3080/?token=${token}\n`));
    return child;
  };
  return { spawn, children, get starts() { return starts; } };
}

function request(port, route, key, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = require('node:http').request({
      host: '127.0.0.1', port, path: route, method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('session API requires the local manager key and never returns credentials from health', async () => {
  const key = 'a'.repeat(64);
  const dsh = fakeDshSpawner(['b'.repeat(64)]);
  const manager = createManager({ key, host: '127.0.0.1', port: 0, spawn: dsh.spawn, killChild: async () => {}, findDshListeners: async () => [] });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const health = await request(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.includes('token'), false);
    const denied = await request(port, '/v1/session', null, {});
    assert.equal(denied.status, 401);
    const session = await request(port, '/v1/session', key, { command: 'dsh.cmd', prefix: [], cwd: 'D:\\project' });
    assert.equal(session.status, 200);
    assert.equal(JSON.parse(session.body).url, `http://127.0.0.1:3080/?token=${'b'.repeat(64)}`);
    const repeated = await request(port, '/v1/session', key, {});
    assert.equal(JSON.parse(repeated.body).url, JSON.parse(session.body).url);
    assert.equal(dsh.starts, 1);
    assert.deepEqual(dsh.children[0].args, ['web', '--host', '127.0.0.1', '--port', '3080', '--no-open']);
  } finally {
    await manager.close();
  }
});

test('restart replaces the one managed DSH process and returns its new auth URL', async () => {
  const key = 'c'.repeat(64);
  const dsh = fakeDshSpawner(['d'.repeat(64), 'e'.repeat(64)]);
  let stops = 0;
  const manager = createManager({ key, port: 0, spawn: dsh.spawn, killChild: async () => { stops += 1; }, findDshListeners: async () => [] });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const first = await request(port, '/v1/session', key, {});
    const second = await request(port, '/v1/restart', key, {});
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(JSON.parse(second.body).url, `http://127.0.0.1:3080/?token=${'e'.repeat(64)}`);
    assert.equal(dsh.starts, 2);
    assert.equal(stops, 1);
  } finally {
    await manager.close();
  }
});

test('restart takes over an unmanaged DSH CLI listener before starting a new session', async () => {
  const key = 'a'.repeat(64);
  const dsh = fakeDshSpawner(['h'.repeat(64)]);
  const listeners = [{
    pid: 1234,
    name: 'node.exe',
    executablePath: String.raw`C:\Program Files\node\node.exe`,
    creationDate: '2026-12-07T08:00:00.0000000Z',
    commandLine: String.raw`"C:\Program Files\node\node.exe" "C:\Users\test\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js" web --host 127.0.0.1 --port 3080 --no-open`
  }];
  const killed = [];
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => listeners,
    getDshProcessInfo: async () => listeners[0],
    killDshProcess: async (listener) => { killed.push(listener.pid); listeners.splice(0); }
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/restart', key, {});
    assert.equal(response.status, 200);
    assert.deepEqual(killed, [1234]);
    assert.equal(dsh.starts, 1);
    assert.equal(JSON.parse(response.body).url, `http://127.0.0.1:3080/?token=${'h'.repeat(64)}`);
  } finally {
    await manager.close();
  }
});

test('restart does not mistake a Node service parameter for the DSH entry point', async () => {
  const key = 'e'.repeat(64);
  const dsh = fakeDshSpawner(['m'.repeat(64)]);
  const listener = {
    pid: 3456,
    name: 'node.exe',
    commandLine: String.raw`"C:\Program Files\node\node.exe" "C:\service\server.js" "C:\Users\test\node_modules\@deepseek-ai\dsh\lib\bin.js" web --host 127.0.0.1 --port 3080 --no-open`
  };
  const killed = [];
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => [listener],
    getDshProcessInfo: async () => listener,
    killDshProcess: async (processInfo) => { killed.push(processInfo.pid); }
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/restart', key, {});
    assert.equal(response.status, 503);
    assert.deepEqual(killed, []);
    assert.equal(dsh.starts, 0);
  } finally {
    await manager.close();
  }
});

test('restart refuses to kill a DSH process when its PID snapshot changed', async () => {
  const key = 'f'.repeat(64);
  const dsh = fakeDshSpawner(['n'.repeat(64)]);
  const listener = {
    pid: 7890,
    name: 'node.exe',
    executablePath: String.raw`C:\Program Files\node\node.exe`,
    creationDate: '2026-12-07T08:00:00.0000000Z',
    commandLine: String.raw`"C:\Program Files\node\node.exe" "C:\Users\test\node_modules\@deepseek-ai\dsh\lib\bin.js" web --host 127.0.0.1 --port 3080 --no-open`
  };
  const changedSnapshot = { ...listener, creationDate: '2026-12-07T08:00:01.0000000Z' };
  const killed = [];
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => [listener],
    getDshProcessInfo: async () => changedSnapshot,
    killDshProcess: async (processInfo) => { killed.push(processInfo.pid); }
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/restart', key, {});
    assert.equal(response.status, 503);
    assert.deepEqual(killed, []);
    assert.equal(dsh.starts, 0);
  } finally {
    await manager.close();
  }
});

test('takeover termination revalidates and kills through the checked process handle', async () => {
  const childProcess = require('node:child_process');
  const { promisify } = require('node:util');
  const modulePath = require.resolve('../shared-manager');
  const listener = {
    pid: 4321,
    name: 'node.exe',
    executablePath: String.raw`C:\Program Files\node\node.exe`,
    creationDate: '2026-12-07T08:00:00.0000000Z',
    commandLine: String.raw`"C:\Program Files\node\node.exe" "C:\Users\test\node_modules\@deepseek-ai\dsh\lib\bin.js" web --host 127.0.0.1 --port 3080 --no-open`
  };
  const listeners = [listener];
  const calls = [];
  const originalExecFile = childProcess.execFile;
  const fakeExecFile = () => {};
  fakeExecFile[promisify.custom] = async (command, args) => {
    calls.push({ command, script: args[3] });
    listeners.splice(0);
    return { stdout: '', stderr: '' };
  };
  childProcess.execFile = fakeExecFile;
  delete require.cache[modulePath];
  let isolatedManagerModule;
  try { isolatedManagerModule = require('../shared-manager'); }
  finally { childProcess.execFile = originalExecFile; }

  const key = 'a'.repeat(64);
  const dsh = fakeDshSpawner(['o'.repeat(64)]);
  const manager = isolatedManagerModule.createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => listeners,
    getDshProcessInfo: async () => listener
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/restart', key, {});
    assert.equal(response.status, 200);
    assert.equal(dsh.starts, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'powershell.exe');
    assert.match(calls[0].script, /System\.Diagnostics\.Process\]::GetProcessById/);
    assert.match(calls[0].script, /MainModule\.FileName/);
    assert.match(calls[0].script, /\$process\.Kill\(\)/);
    assert.match(calls[0].script, /WaitForExit\(5000\)/);
  } finally {
    await manager.close();
  }
});

test('restart preserves a non-DSH process occupying port 3080', async () => {
  const key = 'b'.repeat(64);
  const dsh = fakeDshSpawner(['j'.repeat(64)]);
  const listener = { pid: 5678, name: 'python.exe', commandLine: 'python.exe -m http.server 3080' };
  const killed = [];
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => [listener],
    killDshProcess: async (processInfo) => { killed.push(processInfo.pid); }
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/restart', key, {});
    assert.equal(response.status, 503);
    assert.match(JSON.parse(response.body).error, /3080.*其他程序.*未结束/);
    assert.deepEqual(killed, []);
    assert.equal(dsh.starts, 0);
  } finally {
    await manager.close();
  }
});

test('a normal session does not kill an unmanaged DSH listener', async () => {
  const key = 'c'.repeat(64);
  const dsh = fakeDshSpawner(['k'.repeat(64)]);
  const listener = {
    pid: 9012,
    name: 'node.exe',
    commandLine: String.raw`"C:\node\node.exe" "C:\Users\test\node_modules\@deepseek-ai\dsh\lib\bin.js" web --host 127.0.0.1 --port 3080 --no-open`
  };
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => [listener],
    killDshProcess: async () => assert.fail('a normal session must not take over DSH')
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/session', key, {});
    assert.equal(response.status, 503);
    assert.match(JSON.parse(response.body).error, /点击“启动\/重启 DSH”/);
    assert.equal(dsh.starts, 0);
  } finally {
    await manager.close();
  }
});

test('start fails closed when the port owner cannot be inspected', async () => {
  const key = 'd'.repeat(64);
  const dsh = fakeDshSpawner(['l'.repeat(64)]);
  const manager = createManager({
    key, port: 0, spawn: dsh.spawn, killChild: async () => {},
    findDshListeners: async () => { throw new Error('inspection unavailable'); }
  });
  await manager.listen();
  const port = manager.server.address().port;
  try {
    const response = await request(port, '/v1/session', key, {});
    assert.equal(response.status, 503);
    assert.match(JSON.parse(response.body).error, /无法确认 3080.*没有结束任何进程/);
    assert.equal(dsh.starts, 0);
  } finally {
    await manager.close();
  }
});

test('launch URL and command input are constrained to the local DSH instance', () => {
  assert.equal(parseDshUrl(`http://127.0.0.1:3080/?token=${'f'.repeat(64)}`), `http://127.0.0.1:3080/?token=${'f'.repeat(64)}`);
  assert.equal(parseDshUrl(`http://example.com:3080/?token=${'f'.repeat(64)}`), null);
  assert.equal(parseDshUrl(`http://127.0.0.1:3080/?token=${'f'.repeat(8)}`), null);
  assert.throws(() => normalizeLaunchRequest({ command: 'dsh & calc' }));
  assert.throws(() => normalizeLaunchRequest({ prefix: ['web\ncalc'] }));
});
