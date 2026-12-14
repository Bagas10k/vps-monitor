'use strict';

const DEVICE_FIELDS = ['rx', 'rxPackets', 'rxErrors', 'rxDrops', 'tx', 'txPackets', 'txErrors', 'txDrops'];
const DEVICE_INDEXES = [0, 1, 2, 3, 8, 9, 10, 11];
const TCP_FIELDS = ['ActiveOpens', 'PassiveOpens', 'AttemptFails', 'EstabResets', 'RetransSegs'];
const UDP_FIELDS = ['InDatagrams', 'OutDatagrams', 'NoPorts', 'InErrors', 'RcvbufErrors', 'SndbufErrors'];

function defaultInterface(ipv4, ipv6) {
  const routes = [];
  for (const line of (ipv4 || '').trim().split('\n').slice(1)) {
    const [name, destination, , flags, , , metric, mask] = line.trim().split(/\s+/);
    if (destination === '00000000' && mask === '00000000' && (parseInt(flags, 16) & 1)) routes.push([name, Number(metric)]);
  }
  if (!routes.length) {
    for (const line of (ipv6 || '').trim().split('\n')) {
      const [destination, prefix, source, sourcePrefix, , metric, , , flags, name] = line.trim().split(/\s+/);
      if (/^0{32}$/.test(destination) && prefix === '00' && /^0{32}$/.test(source) && sourcePrefix === '00' && (parseInt(flags, 16) & 0x201) === 1) {
        routes.push([name, parseInt(metric, 16)]);
      }
    }
  }
  return routes.sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
}

function devices(text) {
  const result = new Map();
  for (const line of (text || '').split('\n').slice(2)) {
    const sep = line.lastIndexOf(':');
    if (sep < 0) continue;
    const values = line.slice(sep + 1).trim().split(/\s+/);
    if (values.length < 16 || DEVICE_INDEXES.some((index) => !/^\d+$/.test(values[index]))) continue;
    result.set(line.slice(0, sep).trim(), Object.fromEntries(DEVICE_FIELDS.map((key, i) => [key, BigInt(values[DEVICE_INDEXES[i]])])));
  }
  return result;
}

function snmp(text, ipv6) {
  const lines = (text || '').split('\n');
  const result = {};
  for (let i = 0; i + 1 < lines.length; i++) {
    const keys = lines[i].trim().split(/\s+/);
    if (!['Tcp:', 'Udp:'].includes(keys[0])) continue;
    const values = lines[++i].trim().split(/\s+/);
    if (keys[0] !== values[0] || keys.length !== values.length) continue;
    const fields = keys[0] === 'Tcp:' ? [...TCP_FIELDS, 'CurrEstab'] : UDP_FIELDS;
    result[keys[0]] = Object.fromEntries(fields.flatMap((key) => {
      const raw = values[keys.indexOf(key)];
      return /^\d+$/.test(raw) ? [[key, BigInt(raw)]] : [];
    }));
  }
  const udp6 = {};
  for (const line of (ipv6 || '').split('\n')) {
    const [key, raw] = line.trim().split(/\s+/);
    if (key.startsWith('Udp6') && /^\d+$/.test(raw)) udp6[key.slice(4)] = BigInt(raw);
  }
  return { tcp: result['Tcp:'], udp: result['Udp:'], udp6 };
}

function delta(current, previous, key) {
  if (current?.[key] === undefined || previous?.[key] === undefined || current[key] < previous[key]) return null;
  return Number(current[key] - previous[key]);
}

function createNetworkSampler(read) {
  let previous = new Map(), primary = null, previousPrimary, routeAt = -Infinity;
  let detailsAt = null, detailsDevices = new Map(), protocols = {};
  return function sample(now, dt, detailed) {
    if (now - routeAt >= 5000) {
      primary = defaultInterface(read('/proc/net/route'), read('/proc/net/ipv6_route'));
      routeAt = now;
    }
    const current = devices(read('/proc/net/dev'));
    const iface = current.has(primary) ? primary : null;
    const rate = (key) => iface && iface === previousPrimary && dt > 0 ? (delta(current.get(iface), previous.get(iface), key) || 0) / dt : 0;
    const output = { iface, available: current.size > 0, rx: rate('rx'), tx: rate('tx') };
    previous = current;
    previousPrimary = iface;
    if (!detailed) return output;

    const seconds = detailsAt === null ? 0 : (now - detailsAt) / 1000;
    const rates = (keys, cur, prev) => Object.fromEntries(keys.map((key) => {
      const change = delta(cur, prev, key);
      return [key, seconds > 0 && change !== null ? change / seconds : null];
    }));
    const next = snmp(read('/proc/net/snmp'), read('/proc/net/snmp6'));
    output.details = {
      interfaces: [...current].sort(([a], [b]) => a === b ? 0 : a === iface ? -1 : b === iface ? 1 : a.localeCompare(b)).map(([name, counters]) => ({
        name, ...rates(DEVICE_FIELDS, counters, detailsDevices.get(name)), rxTotal: Number(counters.rx), txTotal: Number(counters.tx),
      })),
      tcp: next.tcp ? { established: next.tcp.CurrEstab === undefined ? null : Number(next.tcp.CurrEstab), ...rates(TCP_FIELDS, next.tcp, protocols.tcp) } : null,
      udp: { ipv4: rates(UDP_FIELDS, next.udp, protocols.udp), ipv6: rates(UDP_FIELDS, next.udp6, protocols.udp6) },
    };
    detailsAt = now;
    detailsDevices = current;
    protocols = next;
    return output;
  };
}

module.exports = { createNetworkSampler };
