'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { StringDecoder } = require('node:string_decoder');

const WINDOW = 60;
const MAX_READ = 256 * 1024; // Per polling, including rotation.
const MAX_LINE = 4096;
const SERVICES = ['studio', 'chat', 'review', 'monitor', 'audit', 'dashboard', 'other'];
const APPLICATIONS = ['vps-monitor', 'jajan-dashboard', '9router', 'hermes-resend-login', 'probe'];
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE'];
const LATENCY = [5, 10, 25, 50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000, 30000, 60000, Infinity];

function createHttpWindow(clock, { services = SERVICES, outbound = false } = {}) {
  let lastAt = null;
  const buckets = Array(WINDOW);

  function record(row) {
    if (!row || !Number.isFinite(row.ts) || !Number.isInteger(row.status) || row.status < 0 || row.status > 599 ||
        !Number.isSafeInteger(row.bytes_read) || row.bytes_read < 0 || !Number.isSafeInteger(row.size) || row.size < 0 ||
        !Number.isFinite(row.duration) || row.duration < 0 || !Number.isFinite(row.duration * 1000) || typeof row.method !== 'string') {
      return false;
    }
    const second = Math.floor(row.ts), now = Math.floor(clock() / 1000);
    if (second < now - WINDOW + 1 || second > now || second < 0) return true;
    const index = second % WINDOW;
    let bucket = buckets[index];
    if (bucket?.second !== second) bucket = buckets[index] = { second, count: 0, rx: 0, tx: 0, status: {}, methods: {}, services: {}, latency: Array(LATENCY.length).fill(0), sum: 0, max: 0 };
    const service = services.includes(row.service) ? row.service : 'other';
    const method = METHODS.includes(row.method) ? row.method : 'OTHER';
    const duration = row.duration * 1000;
    const part = bucket.services[service] ??= { count: 0, errors: 0, rx: 0, tx: 0 };
    bucket.count++; bucket.rx += row.bytes_read; bucket.tx += row.size;
    bucket.status[row.status] = (bucket.status[row.status] || 0) + 1;
    bucket.methods[method] = (bucket.methods[method] || 0) + 1;
    part.count++; part.errors += Number(row.status >= 500); part.rx += row.bytes_read; part.tx += row.size;
    if (row.status >= 400 && row.status < 500) part.clientErrors = (part.clientErrors || 0) + 1;
    if (row.error === true) { bucket.failures = (bucket.failures || 0) + 1; part.failures = (part.failures || 0) + 1; }
    if (outbound) part.duration = (part.duration || 0) + duration;
    bucket.latency[LATENCY.findIndex((bound) => duration <= bound)]++;
    bucket.sum += duration; bucket.max = Math.max(bucket.max, duration);
    lastAt = Math.max(lastAt || 0, row.ts * 1000);
    return true;
  }

  function snapshot(state, since, rejected) {
    const now = clock(), second = Math.floor(now / 1000);
    const output = { state, coverage: since === null ? 0 : Math.max(0, Math.min(WINDOW, (now - since) / 1000)), lastAt, rejected,
      count: 0, rx: 0, tx: 0, status: {}, methods: {}, services: {}, series: [], latency: null };
    let sum = 0, max = 0;
    const latency = Array(LATENCY.length).fill(0);
    for (let t = second - WINDOW + 1; t <= second; t++) {
      const bucket = buckets[t % WINDOW];
      output.series.push(bucket?.second === t ? bucket.count : null);
      if (bucket?.second !== t) {
        if (state === 'ready' && since !== null && t * 1000 >= since) output.series[output.series.length - 1] = 0;
        continue;
      }
      output.count += bucket.count; output.rx += bucket.rx; output.tx += bucket.tx;
      if (bucket.failures) output.failures = (output.failures || 0) + bucket.failures;
      sum += bucket.sum; max = Math.max(max, bucket.max);
      for (const field of ['status', 'methods']) {
        for (const [key, count] of Object.entries(bucket[field])) output[field][key] = (output[field][key] || 0) + count;
      }
      for (const [key, part] of Object.entries(bucket.services)) {
        const total = output.services[key] ??= { count: 0, errors: 0, rx: 0, tx: 0 };
        total.count += part.count; total.errors += part.errors; total.rx += part.rx; total.tx += part.tx;
        if (part.clientErrors) total.clientErrors = (total.clientErrors || 0) + part.clientErrors;
        if (part.failures) total.failures = (total.failures || 0) + part.failures;
        if (outbound) total.meanMs = (total.meanMs || 0) + part.duration;
      }
      latency.forEach((_, i) => { latency[i] += bucket.latency[i]; });
    }
    if (output.count) {
      let seen = 0;
      const i = latency.findIndex((n) => (seen += n) >= Math.ceil(output.count * 0.95));
      output.latency = { mean: sum / output.count, p95: Math.min(LATENCY[i], max), max };
      if (outbound) for (const part of Object.values(output.services)) part.meanMs /= part.count;
    }
    return output;
  }
  return { record, snapshot };
}

function createHttpTraffic(file, clock = Date.now) {
  let handle, position, decoder, pending, skipping, busy = false;
  let identity = null;
  let state = file ? 'waiting' : 'disabled', since = null, rejected = 0;
  const window = createHttpWindow(clock);

  function record(line) {
    try { if (!window.record(JSON.parse(line))) rejected++; } catch { rejected++; }
  }

  function resetReader(offset) {
    position = offset; decoder = new StringDecoder('utf8'); pending = ''; skipping = false;
  }

  async function openLog() {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('invalid log type');
    const id = `${stat.dev}:${stat.ino}`;
    if (since === null) resetReader(stat.size);
    else if (identity !== id || stat.size < position) resetReader(0);
    identity = id;
    since ??= clock();
    return stat;
  }

  async function drain(size, buffer, budget) {
    while (position < size && budget > 0) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position, budget), position);
      if (!bytesRead) break;
      position += bytesRead; budget -= bytesRead;
      const parts = decoder.write(buffer.subarray(0, bytesRead)).split('\n');
      const tail = parts.pop();
      for (const part of parts) {
        if (!skipping) {
          if (pending.length + part.length > MAX_LINE) rejected++;
          else if (pending || part) record(pending + part);
        }
        pending = ''; skipping = false;
      }
      if (!skipping) {
        pending += tail;
        if (pending.length > MAX_LINE) { rejected++; pending = ''; skipping = true; }
      }
    }
    return budget;
  }

  async function poll() {
    if (!file || busy) return;
    busy = true;
    try {
      // Stat the path before sampling the open descriptor, so a rename can be drained.
      const named = await fs.stat(file).catch((err) => { if (err.code !== 'ENOENT') throw err; return null; });
      if (named && !named.isFile()) throw new Error('invalid log type');
      if (!handle && !named) { state = 'waiting'; return; }
      const current = handle ? await handle.stat() : await openLog();
      if (current.size < position) resetReader(0);
      const buffer = Buffer.allocUnsafe(32 * 1024);
      const budget = await drain(current.size, buffer, MAX_READ);
      state = !named ? 'waiting' : position < current.size ? 'lagging' : 'ready';
      if (named && (current.dev !== named.dev || current.ino !== named.ino)) {
        if (position < current.size || !budget) { state = 'lagging'; return; }
        await handle.close(); handle = null;
        const { size } = await openLog();
        await drain(size, buffer, budget);
        state = position < size ? 'lagging' : 'ready';
      }
    } catch {
      state = 'unavailable';
      if (handle) { await handle.close().catch(() => {}); handle = null; }
    } finally { busy = false; }
  }

  return { poll, snapshot: () => window.snapshot(state, since, rejected), close: () => handle?.close() };
}

module.exports = { APPLICATIONS, createHttpTraffic, createHttpWindow, METHODS };
