'use strict';

// Optional NODE_OPTIONS preload for Node services. Diagnostics are passive:
// never consume a response or change the application's error handling.
const { subscribe } = require('node:diagnostics_channel');
const net = require('node:net');
const { APPLICATIONS, METHODS } = require('./http-traffic');
const file = process.env.MONITOR_OUTBOUND_SOCKET;
const app = process.env.MONITOR_OUTBOUND_APP;

function local(host) {
  const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return !name || name === 'localhost' || name.endsWith('.localhost') || /^127\./.test(name) ||
    name === '::1' || /^::ffff:7f[0-9a-f]{2}:/.test(name) || /^::ffff:127\./.test(name) || name === '0.0.0.0' || name === '::';
}

if (file && APPLICATIONS.includes(app)) {
  let channel, ready = false, dropped = 0;
  const requests = new WeakMap();

  function connect() {
    channel = net.createConnection(file);
    channel.unref();
    channel.once('data', () => {
      ready = true;
      if (dropped) { const count = dropped; dropped = 0; send({ dropped: count }); }
    });
    channel.on('error', () => {});
    channel.once('close', () => { ready = false; setTimeout(connect, 2000).unref(); });
    channel.once('connect', () => {
      channel.write(JSON.stringify({ app }) + '\n');
    });
  }

  function send(value) {
    if (!ready || channel.writableNeedDrain || channel.destroyed) { dropped++; return; }
    channel.write(JSON.stringify(value) + '\n');
  }

  function start(request, host) {
    if (local(host)) return;
    requests.set(request, { started: process.hrtime.bigint(), status: 0 });
  }

  function finish(request, error) {
    const item = requests.get(request);
    if (!item) return;
    requests.delete(request);
    send({ ts: Date.now() / 1000, status: item.status, method: METHODS.includes(request.method) ? request.method : 'OTHER',
      duration: Number(process.hrtime.bigint() - item.started) / 1e9, error });
  }

  connect();
  subscribe('undici:request:create', ({ request }) => {
    try { start(request, new URL(request.origin).hostname); } catch {}
  });
  subscribe('undici:request:headers', ({ request, response }) => {
    const item = requests.get(request);
    if (item && response.statusCode >= 200) item.status = response.statusCode;
  });
  subscribe('undici:request:trailers', ({ request }) => finish(request, false));
  subscribe('undici:request:error', ({ request }) => finish(request, true));

  subscribe('http.client.request.created', ({ request }) => {
    if (request.socketPath) return;
    start(request, request.host);
    if (!requests.has(request)) return;
    request.once('close', () => finish(request, true));
  });
  subscribe('http.client.response.finish', ({ request, response }) => {
    const item = requests.get(request);
    if (!item) return;
    item.status = response.statusCode;
    response.once('end', () => finish(request, false));
    response.once('close', () => finish(request, !response.complete));
  });
  subscribe('http.client.request.error', ({ request }) => finish(request, true));
}
