import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as api from '../dist/index.mjs';

const common = createRequire(import.meta.url)('../dist/index.cjs');
const browser = { URL };
runInNewContext(readFileSync(new URL('../dist/index.umd.js', import.meta.url), 'utf8'), browser);
for (const bundle of [api, common, browser.H5RtcTransport]) {
  assert.deepEqual(Object.keys(bundle).sort(), ['createConsoleLogger', 'createDirectTransport', 'createIceServers', 'parseStunUrls']);
  assert.equal(bundle.createIceServers('stun:example.org')[0].urls, 'stun:example.org');
  assert.throws(() => bundle.createDirectTransport({}), /sendRelay/);
}

// Advance timer callbacks in deadline order, draining async SDP work between events.
const native = {};
const jobs = new Map();
let time = 0;
let serial = 0;
function schedule(fn, delay, interval = 0) {
  jobs.set(++serial, { fn, at: time + delay, interval });
  return serial;
}
const drain = () => new Promise(resolve => setImmediate(resolve));
async function tick(ms) {
  const end = time + ms;
  await drain();
  while (true) {
    const next = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next || next[1].at > end) break;
    const [id, job] = next;
    time = job.at;
    if (job.interval) job.at += job.interval;
    else jobs.delete(id);
    job.fn();
    await drain();
  }
  time = end;
}

function stats(local = 'host', remote = 'host') {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { candidateType: local }], ['r', { candidateType: remote }]
  ]);
}
const candidates = [
  'candidate:1 1 udp 1 192.0.2.1 1234 typ host',
  'candidate:2 1 udp 1 device.local 1234 typ srflx',
  'candidate:3 1 udp 1 198.51.100.1 1234 typ srflx'
].map(candidate => ({ candidate }));
const sdp = 'v=0\r\n' + candidates.map(item => 'a=' + item.candidate + '\r\n').join('');

function pair({ relay = 30, direct = 5, legacy = false, options = {}, hostOptions = {} } = {}) {
  const host = {};
  const guest = {};
  for (const [side, other] of [[host, guest], [guest, host]]) {
    Object.assign(side, {
      ready: true, relay: [], wire: [], received: [], routes: [], data: [], logs: [], events: [],
      blockRelay: () => false, silent: false, report: stats(),
      signals(action) { return this.relay.filter(item => item.action === action); }
    });
    class Peer {
      constructor(config) {
        side.pc = this;
        this.config = config;
        this.added = [];
        side.channel = {
          bufferedAmount: 0, readyState: 'connecting',
          send(data) {
            side.wire.push(JSON.parse(data));
            const target = other.channel;
            if (!side.silent) setTimeout(() => target.onmessage({ data }), direct);
          },
          close() { this.readyState = 'closed'; this.onclose?.(); }
        };
      }
      createDataChannel(label, init) {
        side.label = label;
        side.ordered = init.ordered;
        return side.channel;
      }
      createOffer() { return { type: 'offer', sdp }; }
      createAnswer() { return { type: 'answer', sdp }; }
      setLocalDescription(description) { this.localDescription = description; }
      setRemoteDescription(description) {
        this.remoteDescription = description;
        if (description.type === 'offer') this.ondatachannel({ channel: side.channel });
        else {
          for (const endpoint of [host, guest]) endpoint.channel.readyState = 'open';
          for (const endpoint of [host, guest]) endpoint.channel.onopen();
        }
      }
      addIceCandidate(candidate) { this.added.push(candidate); }
      getStats() { return side.report; }
      close() { this.closed = true; }
    }
    side.transport = api.createDirectTransport({
      isHost: () => side === host,
      canPrepare: () => true,
      canUpgrade: () => side.ready,
      peerConnection: Peer,
      now: () => time,
      sendRelay(message, critical, onSent) {
        side.relay.push(message);
        onSent?.();
        if (side.blockRelay(message)) return true;
        const packet = legacy && message.action === 'answer' ? { ...message, directCommit: false } : message;
        setTimeout(() => other.transport.receiveRelay(packet), relay);
        return true;
      },
      receive: payload => side.received.push(payload),
      onRouteChange: (route, rtt) => side.routes.push([route, rtt]),
      onSwitchStart: () => side.events.push('start'),
      onSwitchReady: () => side.events.push('ready'),
      onSettled: () => side.events.push('settled'),
      onFallbackTimeout: () => side.events.push('timeout'),
      isDataPayload: payload => payload.type === 'data',
      onDataRoute: (route, payload) => side.data.push([route, payload]),
      logger: { onSwitch: route => side.logs.push(route) },
      ...options, ...(side === host ? hostOptions : {})
    });
  }
  return [host, guest];
}
const data = id => ({ type: 'data', id });
let count = 0;
async function check(name, test) {
  time = 0;
  jobs.clear();
  await test();
  count++;
  console.log('ok', name);
}

for (const name of ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']) native[name] = globalThis[name];
globalThis.setTimeout = (fn, ms) => schedule(fn, ms);
globalThis.setInterval = (fn, ms) => schedule(fn, ms, ms);
globalThis.clearTimeout = globalThis.clearInterval = id => jobs.delete(id);
try {
  await check('fast LAN switch, ordered drain, callbacks and direct delivery', async () => {
    const [h, g] = pair({ options: { getRelayRtt: () => 60 } });
    const sent = [];
    const send = id => h.transport.send(data(id), false, () => sent.push(id));
    await h.transport.prepare();
    assert.equal(h.label, 'direct');
    assert.equal(h.ordered, true);
    await tick(79);
    send(1);
    assert.equal(h.transport.switching(), false);
    await tick(1);
    assert.equal(h.transport.switching(), true);
    assert.equal(h.signals('prepare').length, 1);
    assert.equal(g.signals('answer')[0].directCommit, true);
    send(2);
    await tick(30);
    assert.deepEqual(g.received, [data(1)]);
    assert.deepEqual(sent, [1]);
    assert.equal(g.transport.switching(), true);
    g.transport.send(data(4));
    await tick(40);
    assert.deepEqual(sent, [1, 2]);
    assert.deepEqual(h.routes, [['direct', 10]]);
    assert.equal(h.wire.filter(p => p.action === 'commit').length, 1);
    assert.equal(g.wire.filter(p => p.action === 'committed').length, 1);
    send(3);
    await tick(10);
    assert.deepEqual(g.received, [data(1), data(2), data(3)]);
    assert.deepEqual(h.received, [data(4)]);
    assert.deepEqual(sent, [1, 2, 3]);
    for (const side of [h, g]) {
      assert.deepEqual(side.events, ['start', 'ready', 'settled']);
      assert.equal(side.transport.getDirectType(), 'lan');
      assert.deepEqual(side.logs, ['LAN']);
      assert.deepEqual(side.data[0], ['server', data(1)]);
    }
  });

  await check('legacy fast track starts before the third relay sample', async () => {
    const [h, g] = pair({ legacy: true });
    await h.transport.prepare();
    await tick(149);
    assert.equal(g.signals('measured')[0].faster, true);
    assert.equal(h.transport.switching(), false);
    await tick(1);
    assert.equal(h.signals('prepare').length, 1);
    assert.equal(h.signals('ping').length, 1);
    await tick(100);
    assert.equal(h.transport.active(), true);
    assert.equal(h.signals('commit').length, 1);
  });

  for (const legacy of [false, true]) {
    await check(legacy ? 'legacy dual measurement and relay commit' : 'normal STUN upgrade at +15 ms', async () => {
      const [h, g] = pair({ relay: 10, direct: 17.5, legacy });
      h.report = g.report = stats('srflx');
      await h.transport.prepare();
      await tick(500);
      for (const side of [h, g]) {
        assert.equal(side.transport.getDirectType(), 'stun');
        assert.deepEqual(side.logs, ['STUN']);
        if (legacy) {
          assert.equal(side.signals('ping').length, 3);
          assert.equal(side.wire.filter(p => p.action === 'ping').length, 3);
          assert.equal(side.signals('measured')[0].faster, true);
        }
      }
      assert.equal(h.signals('commit').length, legacy ? 1 : 0);
      assert.equal(h.wire.some(p => p.action === 'commit'), !legacy);
    });
  }

  await check('slower direct link stays on relay', async () => {
    const [h, g] = pair({ relay: 10, direct: 18 });
    await h.transport.prepare();
    await tick(10000);
    assert.equal(h.signals('measured')[0].faster, false);
    assert.equal(h.signals('prepare').length, 0);
    h.transport.send(data(1));
    await tick(10);
    assert.deepEqual(g.received, [data(1)]);
    assert.equal(h.transport.active(), false);
  });

  await check('defer flushes to relay, nudge retries', async () => {
    const [h, g] = pair();
    g.ready = false;
    await h.transport.prepare();
    await tick(125);
    assert.equal(h.transport.switching(), true);
    let sent = 0;
    h.transport.send(data(1), true, () => sent++);
    await tick(60);
    assert.equal(g.signals('defer').length, 1);
    assert.equal(sent, 1);
    assert.deepEqual(h.data, [['server', data(1)]]);
    g.ready = true;
    g.transport.nudge();
    await tick(300);
    assert.equal(h.signals('prepare').length, 2);
    assert.equal(h.transport.active(), true);
    assert.deepEqual(g.received, [data(1)]);
  });

  await check('host and mDNS filtering in both directions, immediate srflx flush', async () => {
    const iceServers = api.createIceServers('stun:example.org');
    const [h, g] = pair({ options: { allowHostCandidates: false, iceServers } });
    await h.transport.prepare();
    const offer = h.signals('offer')[0];
    assert.doesNotMatch(offer.description.sdp, /host|local/);
    // Simulate an unfiltered remote endpoint on each leg.
    offer.description.sdp = sdp;
    await tick(30);
    const answer = g.signals('answer')[0];
    assert.doesNotMatch(answer.description.sdp, /host|local/);
    answer.description.sdp = sdp;
    await tick(30);
    for (const side of [h, g]) {
      assert.deepEqual(side.pc.config, { iceServers });
      assert.equal(side.pc.remoteDescription.sdp, 'v=0\r\na=' + candidates[2].candidate + '\r\n');
      for (const item of candidates) side.pc.onicecandidate({ candidate: { toJSON: () => item } });
      const signal = side.signals('candidates')[0];
      assert.deepEqual(signal.candidates, [candidates[2]]);
      signal.candidates = candidates;
    }
    await tick(30);
    for (const side of [h, g]) assert.deepEqual(side.pc.added, [candidates[2]]);
  });

  for (const limit of [0, 32768, null]) {
    await check('queue replacement and backpressure ' + (limit ?? 'disabled'), async () => {
      const [h, g] = pair({ hostOptions: {
        getReplaceKey: p => p.type, maxQueueSize: 2,
        replaceableBufferLimit: limit ?? 0,
        ...(limit === null ? { shouldDropOnBackpressure: () => false } : {})
      } });
      const sent = [];
      const send = (id, critical) => h.transport.send(data(id), critical, () => sent.push(id));
      await h.transport.prepare();
      await tick(125);
      assert.equal(send(1), true);
      assert.equal(send(2, true), true);
      assert.equal(send(3), true);
      assert.equal(send(4, true), false);
      await tick(200);
      assert.deepEqual(sent, [2, 3]);
      assert.deepEqual(g.received, [data(2), data(3)]);
      h.channel.bufferedAmount = 1;
      assert.equal(send(5), limit !== 0);
      h.channel.bufferedAmount = 32768;
      assert.equal(send(6), limit !== 0);
      h.channel.bufferedAmount++;
      assert.equal(send(7), limit === null);
      assert.equal(send(8, true), true);
      assert.deepEqual(sent, limit === 0 ? [2, 3, 8] : limit === null ? [2, 3, 5, 6, 7, 8] : [2, 3, 5, 6, 8]);
      h.channel.bufferedAmount = 262145;
      assert.equal(send(9, true), false);
      assert.equal(h.transport.switching(), true);
      assert.equal(sent.includes(9), false);
    });
  }

  await check('delayed send checks congestion twice', async () => {
    const [h, g] = pair({ hostOptions: { sendDelay: 10, getReplaceKey: p => p.type } });
    await h.transport.prepare();
    await tick(500);
    const sent = [];
    const send = id => h.transport.send(data(id), false, () => sent.push(id));
    h.channel.bufferedAmount = 10;
    assert.equal(send(1), false);
    h.channel.bufferedAmount = 0;
    await tick(15);
    assert.equal(send(2), true);
    h.channel.bufferedAmount = 10;
    await tick(15);
    h.channel.bufferedAmount = 0;
    assert.equal(send(3), true);
    assert.deepEqual(sent, []);
    await tick(15);
    assert.deepEqual(sent, [3]);
    assert.deepEqual(g.received, [data(3)]);
  });

  for (const mode of ['lan', 'stun', 'unknown', 'reset', 'fallback']) {
    await check('asynchronous route classification: ' + mode, async () => {
      const [h] = pair();
      let resolve;
      h.report = new Promise(done => { resolve = done; });
      await h.transport.prepare();
      await tick(300);
      assert.deepEqual(h.data, []);
      h.transport.send(data(1));
      h.transport.send(data(2));
      assert.deepEqual(h.data, [['unknown', data(1)], ['unknown', data(2)]]);
      const stale = mode === 'reset' || mode === 'fallback';
      if (stale) h.transport[mode]();
      resolve(mode === 'unknown' ? new Map() : stats(mode === 'stun' ? 'srflx' : 'host'));
      await tick(0);
      assert.equal(h.transport.getDirectType(), stale ? 'unknown' : mode);
      if (stale) {
        assert.equal(h.data.length, 2);
        assert.deepEqual(h.logs, []);
      } else {
        assert.equal(h.data.length, 3);
        assert.deepEqual(h.data[2], [mode, data(2)]);
      }
    });
  }

  await check('channel error, fallback handshake, relay flush and two-second retry', async () => {
    const [h, g] = pair();
    await h.transport.prepare();
    await tick(300);
    h.channel.onerror();
    let sent = 0;
    h.transport.send(data(1), false, () => sent++);
    await tick(59);
    assert.equal(sent, 0);
    assert.equal(g.signals('fallback.ack').length, 1);
    await tick(1);
    assert.equal(sent, 1);
    for (const side of [h, g]) {
      assert.equal(side.routes[1][0], 'relay');
      assert.deepEqual(side.logs, ['LAN', 'SERVER']);
      assert.equal(side.transport.switching(), false);
    }
    await tick(1999);
    await h.transport.prepare();
    assert.deepEqual(g.received, [data(1)]);
    assert.equal(h.signals('offer').length, 1);
    await tick(1);
    await h.transport.prepare();
    assert.equal(h.signals('offer').length, 2);
  });

  await check('silent open channel falls back after eight seconds', async () => {
    const [h, g] = pair();
    await h.transport.prepare();
    await tick(300);
    h.silent = g.silent = true;
    await tick(7800);
    assert.equal(h.transport.active(), true);
    await tick(300);
    for (const side of [h, g]) {
      assert.equal(side.signals('fallback').length, 1);
      assert.equal(side.routes[1][0], 'relay');
    }
  });

  await check('fallback timeout after three retransmissions', async () => {
    const [h] = pair();
    await h.transport.prepare();
    await tick(300);
    h.blockRelay = p => p.action === 'fallback';
    h.channel.close();
    for (let i = 1; i <= 4; i++) {
      await tick(1499);
      assert.equal(h.signals('fallback').length, i);
      assert.equal(h.events.includes('timeout'), false);
      await tick(1);
    }
    await tick(3000);
    assert.equal(h.events.filter(e => e === 'timeout').length, 1);
    assert.equal(h.signals('fallback').length, 4);
    h.transport.reset();
    h.transport.relayConnected();
    h.transport.relayConnected();
    assert.deepEqual(h.logs, ['LAN', 'SERVER']);
  });

  for (const [block, deadline, reason] of [
    ['answer', 8000, 'connection timed out'],
    ['pong', 8060, 'probe timed out'],
    ['prepared', 7120, 'switch timed out']
  ]) {
    await check(reason, async () => {
      const [h, g] = pair();
      g.blockRelay = p => p.action === block;
      if (block === 'pong') g.silent = true;
      await h.transport.prepare();
      await tick(deadline - 1);
      assert.equal(h.signals('cancel').length, 0);
      await tick(1);
      assert.equal(h.signals('cancel')[0].reason, reason);
    });
  }

  await check('missing global WebRTC skips once until reset and resolves the constructor again', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
    const events = [];
    const signals = [];
    const transport = api.createDirectTransport({
      isHost: () => true,
      canUpgrade: () => true,
      now: () => time,
      receive() {},
      sendRelay(message) {
        signals.push(message);
        return true;
      },
      logger: { onEvent: (event, details) => events.push([event, details]) }
    });
    try {
      delete globalThis.RTCPeerConnection;
      await transport.prepare();
      for (const delay of [10000, 20000, 30000, 1000]) {
        await tick(delay);
        await transport.prepare();
      }
      assert.deepEqual(events, [['direct skipped', { reason: 'WebRTC unavailable' }]]);
      assert.deepEqual(signals, []);

      transport.reset();
      globalThis.RTCPeerConnection = class {
        createDataChannel() { return { close() {} }; }
        createOffer() { return { type: 'offer', sdp }; }
        setLocalDescription() {}
        close() {}
      };
      await transport.prepare();
      assert.deepEqual(signals.map(message => message.action), ['offer']);
      assert.equal(events.length, 1);
    } finally {
      if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original);
      else delete globalThis.RTCPeerConnection;
      transport.reset();
    }
  });

  await check('unavailable, exponential backoff and reset', async () => {
    const [h] = pair();
    h.blockRelay = () => true;
    await h.transport.prepare();
    for (const [reason, delay] of [
      ['local transport unavailable', 2000], ['local transport unavailable', 10000],
      ['failed', 10000], ['failed', 20000], ['failed', 30000], ['failed', 30000], ['reset', 10000]
    ]) {
      if (reason === 'reset') {
        h.transport.reset();
        await h.transport.prepare();
      }
      const offers = h.signals('offer');
      const { type, id } = offers.at(-1);
      h.transport.receiveRelay({ type, id, action: 'cancel', reason });
      await tick(delay - 1);
      await h.transport.prepare();
      assert.equal(h.signals('offer').length, offers.length);
      await tick(1);
      await h.transport.prepare();
      assert.equal(h.signals('offer').length, offers.length + 1);
    }
  });
} finally {
  Object.assign(globalThis, native);
}
console.log('Transport: ' + count + ' scenarios and ESM, CJS, UMD exports passed');
