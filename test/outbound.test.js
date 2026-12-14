'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createOutboundCollector } = require('../outbound-collector');

test('outbound preload records fetch and core HTTP outcomes without altering clients', { timeout: 10000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-out-'));
  const socket = path.join(dir, 'stats.sock');
  const collect = createOutboundCollector(socket);
  const target = http.createServer((req, res) => {
    if (req.url === '/fail') return req.socket.destroy();
    res.writeHead(418); res.end('example');
  });
  t.after(() => { collect.server.close(); target.close(); fs.rmSync(dir, { recursive: true }); });
  target.listen(0, '127.0.0.1');
  await Promise.all([once(target, 'listening'), once(collect.server, 'listening')]);
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
  const code = `
    const http = require('node:http');
    const dns = require('node:dns');
    dns.lookup = (host, options, cb) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      queueMicrotask(() => options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
    };
    const port = process.argv[1];
    async function run() {
      const response = await fetch('http://example.test:' + port + '/?private=secret');
      if (await response.text() !== 'example') throw Error('unexpected body');
      await new Promise((resolve, reject) => http.get('http://example.test:' + port, (res) => {
        res.resume(); res.on('end', resolve);
      }).on('error', reject));
      await new Promise((resolve) => http.get('http://example.test:' + port + '/fail').on('error', resolve));
      const local = await fetch('http://127.0.0.1:' + port);
      await local.text();
    }
    process.stdin.once('data', () => run().catch((err) => { console.error(err); process.exitCode = 1; }));
  `;
  const child = spawn(process.execPath, ['--require', path.resolve(__dirname, '../outbound-http.js'), '-e', code, String(target.address().port)], {
    env: { ...process.env, NODE_OPTIONS: '', MONITOR_OUTBOUND_SOCKET: socket, MONITOR_OUTBOUND_APP: 'probe' },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  t.after(() => child.kill());
  const done = once(child, 'exit');
  while (!collect.snapshot().applications.includes('probe')) await delay(10);
  child.stdin.end('start');
  assert.deepEqual(await done, [0, null]);
  const result = collect.snapshot();
  assert.equal(result.count, 3);
  assert.equal(result.failures, 1);
  assert.deepEqual(result.status, { 0: 1, 418: 2 });
  assert.equal(result.services.probe.clientErrors, 2);
  assert.equal(result.dropped, 0);
  assert.ok(result.latency.p95 > 0);
  assert.doesNotMatch(JSON.stringify(result), /example\.test|private|secret/);
});

test('Python Resend adapter records HTTP rejection and transport failure without sending mail', { timeout: 10000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-python-out-'));
  const socket = path.join(dir, 'stats.sock');
  const collect = createOutboundCollector(socket);
  const target = http.createServer((req, res) => {
    if (req.url === '/disconnect') return req.socket.destroy();
    res.writeHead(422); res.end();
  });
  t.after(() => { collect.server.close(); target.close(); fs.rmSync(dir, { recursive: true }); });
  target.listen(0, '127.0.0.1');
  await Promise.all([once(target, 'listening'), once(collect.server, 'listening')]);
  const code = `
import sys
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler
from hermes_http_telemetry import open_resend

opener = build_opener(ProxyHandler({}))
origin = 'http://127.0.0.1:' + sys.argv[1]
try:
    open_resend(opener, Request(origin, b'fake-only'), timeout=2)
except HTTPError as err:
    assert err.code == 422
    err.close()
else:
    raise AssertionError('HTTPError not propagated')
try:
    open_resend(opener, Request(origin + '/disconnect', b'fake-only'), timeout=2)
except OSError:
    pass
else:
    raise AssertionError('transport error not propagated')
  `;
  const child = spawn('python3', ['-B', '-c', code, String(target.address().port)], {
    env: { ...process.env, PYTHONPATH: path.resolve(__dirname, '../deploy'), MONITOR_OUTBOUND_SOCKET: socket },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(() => child.kill());
  assert.deepEqual(await once(child, 'exit'), [0, null]);
  const result = collect.snapshot();
  assert.equal(result.count, 2);
  assert.equal(result.failures, 1);
  assert.equal(result.status[422], 1);
  assert.equal(result.status[0], 1);
  assert.equal(result.services['hermes-resend-login'].count, 2);
  assert.ok(result.services['hermes-resend-login'].meanMs > 0);
  assert.equal(result.rejected, 0);
  assert.doesNotMatch(JSON.stringify(result), /fake-only|127\.0\.0\.1/);
});
