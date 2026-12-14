'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createNetworkSampler } = require('../network-traffic');
const { createHttpTraffic } = require('../http-traffic');

test('network sampling selects IPv6 fallback, separates interfaces and handles resets', () => {
  const zeros = '0'.repeat(32);
  const files = {
    '/proc/net/route': 'Iface Destination Gateway Flags RefCnt Use Metric Mask\neth9 00000000 00000000 0 0 0 0 00000000',
    '/proc/net/ipv6_route': `${zeros} 00 ${zeros} 00 ${zeros} 00000001 0 0 00000201 lo\n${zeros} 00 ${zeros} 00 ${zeros} 00000002 0 0 00000003 eth0`,
  };
  function setCounters(rx, tx, opens, udp6, rxDrops) {
    files['/proc/net/dev'] = `header\nheader\n eth0: ${rx} 5 0 ${rxDrops} 0 0 0 0 ${tx} 5 0 0 0 0 0 0\n lo: 900 10 0 0 0 0 0 0 900 10 0 0 0 0 0 0`;
    files['/proc/net/snmp'] = `Tcp: MaxConn ActiveOpens PassiveOpens CurrEstab RetransSegs\nTcp: -1 ${opens} 2 7 8\nUdp: InDatagrams OutDatagrams\nUdp: 1 3`;
    files['/proc/net/snmp6'] = `Udp6InDatagrams ${udp6}\n`;
  }
  const sample = createNetworkSampler((file) => files[file]);
  setCounters(9007199254740992n, 10, 3, 4, 0);
  assert.equal(sample(1000, 0, true).details.interfaces[0].rx, null);
  setCounters(9007199254740993n, 40, 5, 9, 2);
  const next = sample(2000, 1, true);
  assert.equal(next.iface, 'eth0');
  assert.equal(next.rx, 1);
  assert.equal(next.tx, 30);
  assert.equal(next.details.interfaces[0].rxDrops, 2);
  assert.equal(next.details.interfaces[1].rx, 0);
  assert.equal(next.details.tcp.ActiveOpens, 2);
  assert.equal(next.details.tcp.established, 7);
  assert.equal(next.details.udp.ipv6.InDatagrams, 5);
  assert.equal(next.details.udp.ipv6.OutDatagrams, null);
  setCounters(10, 1, 0, 0, 0);
  const reset = sample(3000, 1, true);
  assert.equal(reset.rx, 0);
  assert.equal(reset.details.interfaces[0].rx, null);
  assert.equal(reset.details.tcp.ActiveOpens, null);
  files['/proc/net/route'] = 'Iface Destination Gateway Flags RefCnt Use Metric Mask\neth0 00000000 00000000 1 0 0 20 00000000\nlo 00000000 00000000 1 0 0 10 00000000';
  assert.equal(sample(6000, 3, true).iface, 'lo');
});

test('HTTP collector bounds input, counts each response once across rotation and expires old buckets', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-http-'));
  const file = path.join(dir, 'http.jsonl');
  let now = 100000;
  const monitor = createHttpTraffic(file, () => now);
  t.after(async () => { await monitor.close(); await fs.rm(dir, { recursive: true }); });
  const row = (fields) => JSON.stringify({ ts: now / 1000, status: 200, bytes_read: 0, size: 10, duration: 0.015, service: 'studio', method: 'GET', ...fields }) + '\n';
  await monitor.poll();
  assert.equal(monitor.snapshot().state, 'waiting');
  await fs.writeFile(file, row({}));
  await monitor.poll();
  assert.equal(monitor.snapshot().count, 0, 'skip old log on startup');
  const split = row({});
  await fs.appendFile(file, split.slice(0, 20));
  await monitor.poll();
  assert.equal(monitor.snapshot().count, 0, 'incomplete writes are held');
  await fs.appendFile(file, split.slice(20) + 'x'.repeat(5000) + '\ninvalid\n');
  await fs.rename(file, file + '.rotated');
  await fs.writeFile(file, row({ service: 'chat', method: 'POST', size: 100, status: 502, bytes_read: 50, duration: 0.45 }));
  await monitor.poll();
  await monitor.poll();
  const snap = monitor.snapshot();
  assert.equal(snap.state, 'ready');
  assert.equal(snap.count, 2);
  assert.equal(snap.rejected, 2);
  assert.deepEqual(snap.status, { 200: 1, 502: 1 });
  assert.deepEqual(snap.methods, { GET: 1, POST: 1 });
  assert.deepEqual(snap.services.chat, { count: 1, errors: 1, rx: 50, tx: 100 });
  assert.deepEqual(snap.latency, { mean: 232.5, p95: 450, max: 450 });
  assert.equal(snap.series.at(-1), 2);
  now += 60000;
  assert.equal(monitor.snapshot().count, 0);
  assert.equal(monitor.snapshot().series.at(-1), 0);
});
