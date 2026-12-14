'use strict';

const net = require('node:net');
const fs = require('node:fs');
const { APPLICATIONS, createHttpWindow } = require('./http-traffic');

function createOutboundCollector(file, clock = Date.now) {
  const window = createHttpWindow(clock, { services: APPLICATIONS, outbound: true });
  const connections = new Map();
  let state = file ? 'waiting' : 'disabled', since = null, rejected = 0, dropped = 0;
  let server;
  if (file) {
    server = net.createServer((socket) => {
      let app, pending = '';
      socket.setEncoding('utf8');
      const handshake = setTimeout(() => socket.destroy(), 3000).unref();
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(handshake);
        if (app) connections.set(app, connections.get(app) - 1);
        if (![...connections.values()].some(Boolean)) { if (state === 'ready') state = 'waiting'; since = null; }
      });
      socket.on('data', (data) => {
        const lines = (pending + data).split('\n'); pending = lines.pop();
        if (pending.length > 512) { rejected++; socket.destroy(); return; }
        for (const line of lines) {
          try {
            if (line.length > 512) throw new Error();
            const row = JSON.parse(line);
            if (!app) {
              if (!APPLICATIONS.includes(row.app)) { rejected++; socket.destroy(); return; }
              app = row.app;
              clearTimeout(handshake);
              connections.set(app, (connections.get(app) || 0) + 1);
              if (state !== 'unavailable') { state = 'ready'; since ??= clock(); }
              socket.write('ready\n');
            } else if (Number.isSafeInteger(row.dropped) && row.dropped > 0) dropped += row.dropped;
            else if (!window.record({ ...row, service: app, bytes_read: 0, size: 0 })) rejected++;
          } catch { rejected++; }
        }
      });
    });
    server.maxConnections = 32;
    server.on('error', () => { state = 'unavailable'; });
    server.listen(file, () => {
      try { fs.chmodSync(file, 0o600); } catch { state = 'unavailable'; server.close(); }
    });
    server.unref();
  }
  return {
    server,
    snapshot: () => ({ ...window.snapshot(state, since, rejected), applications: APPLICATIONS.filter((app) => connections.get(app) > 0), dropped }),
  };
}

module.exports = { createOutboundCollector };
