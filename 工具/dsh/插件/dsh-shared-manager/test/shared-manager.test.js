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
  const manager = createManager({ key, host: '127.0.0.1', port: 0, spawn: dsh.spawn, killChild: async () => {} });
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
  const manager = createManager({ key, port: 0, spawn: dsh.spawn, killChild: async () => { stops += 1; } });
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

test('launch URL and command input are constrained to the local DSH instance', () => {
  assert.equal(parseDshUrl(`http://127.0.0.1:3080/?token=${'f'.repeat(64)}`), `http://127.0.0.1:3080/?token=${'f'.repeat(64)}`);
  assert.equal(parseDshUrl(`http://example.com:3080/?token=${'f'.repeat(64)}`), null);
  assert.equal(parseDshUrl(`http://127.0.0.1:3080/?token=${'f'.repeat(8)}`), null);
  assert.throws(() => normalizeLaunchRequest({ command: 'dsh & calc' }));
  assert.throws(() => normalizeLaunchRequest({ prefix: ['web\ncalc'] }));
});
