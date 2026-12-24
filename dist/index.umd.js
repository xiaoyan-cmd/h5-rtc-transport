(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory(global.H5RtcTransport = {}));
})(this, (function (exports) { 'use strict';

  const noop = () => {};

  function createDirectTransport({
    sendRelay, receive, isHost, canUpgrade, canPrepare = canUpgrade,
    onRouteChange = noop, onSwitchStart = noop, onSwitchReady = noop,
    onFallbackTimeout = noop, onSettled = noop,
    isDataPayload = () => false, onDataRoute = noop,
    getReplaceKey = () => null,
    shouldDropOnBackpressure = (payload, critical) => !critical && getReplaceKey(payload, critical) != null,
    replaceableBufferLimit = 0, maxQueueSize = 128, maxBufferedAmount = 262144,
    signalType = 'lan.signal', channelLabel = 'direct',
    iceServers = [], allowHostCandidates = true, getRelayRtt = () => null,
    sendDelay = 0, logger = null, peerConnection,
    now: clock = () => globalThis.performance?.now?.() ?? Date.now()
  }) {
    for (const [name, fn] of Object.entries({ sendRelay, receive, isHost, canUpgrade })) {
      if (typeof fn !== 'function') throw new TypeError(name + ' must be a function');
    }
    const getPeerConstructor = () => peerConnection ?? globalThis.RTCPeerConnection ?? globalThis.window?.RTCPeerConnection;
    let peer = null;
    let retryAt = 0;
    let retryDelay = 10000;
    let retryingUnavailable = false;
    let attemptSequence = 0;
    let queued = [];
    let reportRelayOnConnect = false;
    let lastDataConnection = null;
    let lastDataPayload = null;

    const recordData = (payload, connection = null) => {
      if (!isDataPayload(payload)) return;
      lastDataConnection = connection;
      lastDataPayload = payload;
      onDataRoute(connection ? connection.directType : 'server', lastDataPayload);
    };
    const average = samples => samples.reduce((sum, value) => sum + value, 0) / samples.length;
    const currentRelayRtt = connection => {
      if (connection.relayRtts.length) return average(connection.relayRtts);
      const known = connection.relayRttAtSwitch === undefined ? getRelayRtt() : connection.relayRttAtSwitch;
      return Number.isFinite(known) && known >= 0 ? known : null;
    };
    const candidateType = ({ candidate }) => /\.local\.?(?:\s|$)/i.test(candidate) ? 'mdns'
      : /\btyp\s+(\w+)/i.exec(candidate)?.[1]?.toLowerCase();
    const allowCandidate = type => allowHostCandidates || (type !== 'host' && type !== 'mdns');
    const filterSdp = sdp => allowHostCandidates || typeof sdp !== 'string' ? sdp
      : sdp.replace(/^a=(candidate:[^\r\n]*)(?:\r?\n|$)/gm,
        (line, candidate) => allowCandidate(candidateType({ candidate })) ? line : '');
    const switching = () => !!peer && ['preparing', 'prepared', 'committing', 'fallback'].includes(peer.phase);
    const active = () => peer?.phase === 'active';
    const signal = (connection, action, data = {}) => sendRelay({ type: signalType, id: connection.id, action, ...data });
    const log = (event, details) => logger?.onEvent?.(event, details);
    const logSwitch = (route, details) => logger?.onSwitch?.(route, details);

    function clearConnectionTimeout(connection) {
      clearTimeout(connection.timeout);
      clearInterval(connection.timeout);
      connection.timeout = null;
    }

    function setConnectionTimeout(connection, callback, delay) {
      clearConnectionTimeout(connection);
      connection.timeout = setTimeout(() => {
        if (peer !== connection) return;
        connection.timeout = null;
        callback();
      }, delay);
    }

    function closePeer() {
      const previous = peer;
      peer = null;
      if (!previous) return;
      clearConnectionTimeout(previous);
      clearTimeout(previous.candidateTimer);
      clearInterval(previous.probeTimer);
      previous.channel?.close();
      previous.pc.close();
    }

    function flush() {
      const pending = queued;
      queued = [];
      pending.forEach(({ payload, critical, onSent }) => send(payload, critical, onSent));
    }

    function abort(reason, notify = true) {
      const connection = peer;
      if (!connection) return;
      // A busy or unsupported peer gets one early retry.
      const wasSwitching = switching();
      if (!notify && reason === 'local transport unavailable') {
        retryAt = clock() + (retryingUnavailable ? Math.max(10000, retryDelay) : 2000);
        retryingUnavailable = true;
      } else {
        retryingUnavailable = false;
        retryAt = clock() + retryDelay;
        retryDelay = Math.min(30000, retryDelay * 2);
      }
      if (notify) signal(connection, 'cancel', { reason });
      log('direct skipped', {
        reason, iceState: connection.pc.iceConnectionState, channelState: connection.channel?.readyState ?? 'none',
        localCandidateTypes: [...connection.localCandidateTypes], remoteCandidateTypes: [...connection.remoteCandidateTypes]
      });
      closePeer();
      flush();
      if (wasSwitching) onSwitchReady();
      onSettled();
    }

    function finishFallback(connection) {
      if (peer !== connection || connection.phase !== 'fallback') return;
      const rtt = currentRelayRtt(connection);
      retryAt = clock() + retryDelay;
      retryDelay = Math.min(30000, retryDelay * 2);
      closePeer();
      logSwitch('SERVER', { reason: connection.fallbackReason || 'peer requested fallback',
        relayRttMs: rtt === null ? null : Math.round(rtt) });
      onRouteChange('relay', rtt);
      flush();
      onSwitchReady();
      onSettled();
    }

    function fallback(reason = 'data channel unavailable') {
      const connection = peer;
      if (!connection || connection.phase === 'fallback') return;
      if (!active() && connection.phase !== 'committing' && connection.phase !== 'prepared') {
        abort(reason);
        return;
      }
      connection.phase = 'fallback';
      connection.fallbackReason = reason;
      clearConnectionTimeout(connection);
      clearInterval(connection.probeTimer);
      log('falling back', { reason });
      onSwitchStart();
      let retries = 0;
      connection.timeout = setInterval(() => {
        if (peer !== connection) return;
        if (retries++ >= 3) {
          clearConnectionTimeout(connection);
          onFallbackTimeout();
          return;
        }
        signal(connection, 'fallback', { reason });
      }, 1500);
      signal(connection, 'fallback', { reason });
    }

    function sendDirect(connection, message, delayed = false, critical = false, onSent) {
      const channel = connection.channel;
      const congested = () => message.action === 'game' &&
        channel.bufferedAmount > replaceableBufferLimit && shouldDropOnBackpressure(message.payload, critical);
      if (peer !== connection || channel?.readyState !== 'open') return false;
      if (congested()) return null;
      const transmit = () => {
        if (peer !== connection || connection.phase === 'fallback' || channel.readyState !== 'open') return false;
        if (congested()) return null;
        try {
          if (channel.bufferedAmount > maxBufferedAmount) throw new Error('data channel backlog');
          channel.send(JSON.stringify(message));
        } catch (error) {
          fallback(error.message);
          return false;
        }
        if (message.action === 'game') recordData(message.payload, connection);
        onSent?.();
        return true;
      };
      if (delayed && sendDelay > 0) {
        setTimeout(transmit, sendDelay);
        return true;
      }
      return transmit();
    }

    function send(payload, critical = false, onSent) {
      if (switching()) {
        const key = critical ? null : getReplaceKey(payload, critical);
        if (key != null) queued = queued.filter(item => item.key !== key);
        if (queued.length >= maxQueueSize) return false;
        queued.push({ payload, critical, onSent, key });
        return true;
      }
      if (!active()) return sendRelay(payload, critical, () => {
        recordData(payload);
        onSent?.();
      });
      const sent = sendDirect(peer, { action: 'game', payload }, true, critical, onSent);
      if (sent === false) fallback();
      return sent === true;
    }

    async function logDirectSwitch(connection, rtt) {
      const knownRelay = currentRelayRtt(connection);
      const relayRttMs = knownRelay === null ? null : Math.round(knownRelay);
      let local, remote;
      try {
        const stats = await connection.pc.getStats?.();
        if (stats) {
          const entries = [...stats.values()];
          const transport = entries.find(entry => entry.type === 'transport' && entry.selectedCandidatePairId);
          const pairs = entries.filter(entry => entry.type === 'candidate-pair');
          const succeeded = pairs.filter(pair => pair.state === 'succeeded');
          const pair = stats.get(transport?.selectedCandidatePairId) || pairs.find(pair => pair.selected) ||
            succeeded.find(pair => pair.nominated) ||
            succeeded.find(pair => pair.bytesSent > 0 || pair.bytesReceived > 0) ||
            (succeeded.length === 1 ? succeeded[0] : null);
          if (pair) {
            local = stats.get(pair.localCandidateId);
            remote = stats.get(pair.remoteCandidateId);
          }
        }
      } catch (error) {}
      if (peer !== connection || !active()) return;
      const localType = local?.candidateType ?? null;
      const remoteType = remote?.candidateType ?? null;
      const usedStun = connection.localCandidateTypes.has('srflx') || connection.remoteCandidateTypes.has('srflx');
      const route = !localType || !remoteType ? 'P2P'
        : (localType === 'srflx' || remoteType === 'srflx' ||
          ((localType === 'prflx' || remoteType === 'prflx') && usedStun)) ? 'STUN'
        : (localType === 'host' && remoteType === 'host') ? 'LAN'
        : 'P2P';
      connection.directType = route === 'LAN' ? 'lan' : route === 'STUN' ? 'stun' : 'unknown';
      // Only backfill the most recent application payload on this connection.
      if (lastDataConnection === connection) onDataRoute(connection.directType, lastDataPayload);
      logSwitch(route, {
        localType, remoteType, protocol: local?.protocol ?? remote?.protocol ?? null,
        localCandidateTypes: [...connection.localCandidateTypes], remoteCandidateTypes: [...connection.remoteCandidateTypes],
        directRttMs: rtt === null ? null : Math.round(rtt), relayRttMs
      });
    }

    function activate(connection) {
      clearConnectionTimeout(connection);
      clearInterval(connection.probeTimer);
      connection.probeTimer = setInterval(() => probe(connection), 1000);
      connection.phase = 'active';
      connection.lastDirectAt = clock();
      retryDelay = 2000;
      // Save the relay estimate before the caller switches to direct samples.
      connection.relayRttAtSwitch = currentRelayRtt(connection);
      const rtt = connection.directRtts.length ? average(connection.directRtts) : null;
      void logDirectSwitch(connection, rtt);
      onRouteChange('direct', rtt);
      flush();
      onSwitchReady();
      onSettled();
    }

    function handleCommit(connection) {
      if (isHost() || connection.phase !== 'prepared') return;
      connection.phase = 'committing';
      if (connection.channel?.readyState !== 'open' || !canUpgrade()) {
        fallback('commit unavailable');
        return;
      }
      if (!sendDirect(connection, { action: 'committed' })) {
        fallback('commit receipt failed');
        return;
      }
      activate(connection);
    }

    function considerUpgrade(connection, announceReady = false) {
      if (peer !== connection || connection.phase !== 'probing') return;
      // Legacy peers measure both paths and commit over the relay.
      const quickHost = isHost() && connection.directCommit;
      const directRtt = average(connection.directRtts);
      const relayRtt = currentRelayRtt(connection);
      const quickMeasured = connection.directRtts.length >= 2 && relayRtt !== null;
      const fastTrack = quickMeasured && (quickHost || connection.relayRtts.length > 0) &&
        directRtt + 40 <= relayRtt && directRtt * 2 <= relayRtt;
      const measured = connection.directRtts.length >= 3 && connection.relayRtts.length >= 3 &&
        !connection.pings.direct && !connection.pings.relay;
      if (!(quickHost ? quickMeasured : fastTrack || measured)) {
        if (announceReady && connection.reported) signal(connection, 'measured', { faster: true });
        return;
      }
      if (connection.timeout) {
        clearConnectionTimeout(connection);
        clearInterval(connection.probeTimer);
        connection.probeTimer = setInterval(() => probe(connection), 5000);
      }
      const faster = fastTrack || directRtt <= relayRtt + 15;
      if (connection.reported !== faster || (announceReady && faster)) {
        connection.reported = faster;
        signal(connection, 'measured', { faster });
      }
      if (faster && isHost() && (quickHost || connection.remoteMeasured)) {
        if (!canUpgrade()) {
          return;
        }
        // The ordered relay drains both directions before the commit.
        connection.phase = 'preparing';
        onSwitchStart();
        setConnectionTimeout(connection, () => {
          if (['preparing', 'prepared', 'committing'].includes(connection.phase)) fallback('switch timed out');
        }, 7000);
        signal(connection, 'prepare');
      }
    }

    function probe(connection) {
      if (peer !== connection || connection.phase === 'fallback') return;
      if (connection.phase !== 'active' && connection.phase !== 'probing') return;
      if (connection.phase === 'probing' && !canPrepare()) return;
      const now = clock();
      if (connection.phase === 'active' && now - connection.lastDirectAt >= 8000) {
        fallback('direct channel silent');
        return;
      }
      if (connection.phase === 'active' && now - (connection.lastProbeAt || 0) < 1000) return;
      connection.lastProbeAt = now;
      for (const path of ['direct', 'relay']) {
        const samples = path === 'direct' ? connection.directRtts : connection.relayRtts;
        if (connection.phase === 'probing' && connection.reported === null && samples.length >= 3) continue;
        const pending = connection.pings[path];
        if (pending && now - pending.at < 2500) continue;
        const id = ++connection.pingId;
        connection.pings[path] = { id, at: now };
        if (path === 'direct') sendDirect(connection, { action: 'ping', pingId: id }, true);
        else signal(connection, 'ping', { pingId: id });
      }
    }

    function recordPong(connection, path, pingId) {
      const pending = connection.pings[path];
      if (!pending || pending.id !== pingId) return;
      const samples = path === 'direct' ? connection.directRtts : connection.relayRtts;
      samples.push(Math.max(0, clock() - pending.at));
      if (samples.length > 4) samples.shift();
      connection.pings[path] = null;
      considerUpgrade(connection);
      if (connection.phase === 'probing' && connection.reported === null) probe(connection);
    }

    function bindChannel(connection, channel) {
      if (connection.channel) { channel.close(); return; }
      connection.channel = channel;
      channel.onopen = () => {
        if (peer !== connection || connection.phase !== 'probing') return;
        setConnectionTimeout(connection, () => {
          if (connection.phase === 'probing') fallback('probe timed out');
        }, 8000);
        probe(connection);
        connection.probeTimer = setInterval(() => probe(connection), 350);
      };
      channel.onmessage = event => {
        if (peer !== connection || typeof event.data !== 'string') return;
        let message;
        try { message = JSON.parse(event.data); } catch (error) { return; }
        if (!message || typeof message !== 'object') return;
        connection.lastDirectAt = clock();
        if (message.action === 'ping') {
          sendDirect(connection, { action: 'pong', pingId: message.pingId }, true);
        } else if (message.action === 'pong') {
          recordPong(connection, 'direct', message.pingId);
        } else if (message.action === 'commit') {
          handleCommit(connection);
        } else if (message.action === 'committed' && isHost() && connection.phase === 'committing') {
          activate(connection);
        } else if (message.action === 'game' && active()) {
          recordData(message.payload, connection);
          receive(message.payload);
        }
      };
      channel.onclose = () => { if (peer === connection) fallback('data channel closed'); };
      channel.onerror = () => { if (peer === connection) fallback('data channel error'); };
    }

    function flushCandidates(connection) {
      clearTimeout(connection.candidateTimer);
      connection.candidateTimer = null;
      if (peer === connection && connection.candidates.length) {
        signal(connection, 'candidates', { candidates: connection.candidates.splice(0) });
      }
    }

    function signalDescription(connection, action, { type, sdp }) {
      if (peer !== connection) return;
      signal(connection, action, { description: { type, sdp: filterSdp(sdp) },
        ...(action === 'answer' ? { directCommit: true } : {}) });
      connection.descriptionSent = true;
      flushCandidates(connection);
    }

    function createPeer(id) {
      const Peer = getPeerConstructor();
      const pc = new Peer({ iceServers });
      const connection = { id, pc, phase: 'probing', channel: null, candidates: [], directType: 'unknown',
        localCandidateTypes: new Set(), remoteCandidateTypes: new Set(),
        remoteCandidates: [], directRtts: [], relayRtts: [], pings: {}, pingId: 0,
        reported: null, remoteMeasured: false, candidateCount: 0 };
      peer = connection;
      setConnectionTimeout(connection, () => {
        if (connection.phase === 'probing') fallback('connection timed out');
      }, 8000);
      pc.onicecandidate = event => {
        if (peer !== connection || !event.candidate || connection.candidateCount++ >= 64) return;
        const candidate = event.candidate.toJSON();
        const type = candidateType(candidate);
        if (!allowCandidate(type)) return;
        if (type) connection.localCandidateTypes.add(type);
        connection.candidates.push(candidate);
        if (!connection.descriptionSent) return;
        if (type === 'srflx') flushCandidates(connection);
        else if (!connection.candidateTimer) {
          connection.candidateTimer = setTimeout(() => flushCandidates(connection), 20);
        }
      };
      pc.ondatachannel = event => bindChannel(connection, event.channel);
      pc.onconnectionstatechange = () => {
        if (peer === connection && ['failed', 'closed'].includes(pc.connectionState)) fallback('peer connection failed');
      };
      pc.oniceconnectionstatechange = () => {
        if (peer === connection && pc.iceConnectionState === 'failed') fallback('local network unreachable');
      };
      return connection;
    }

    async function setRemoteDescription(connection, description) {
      if (!allowHostCandidates && typeof description?.sdp === 'string') {
        description = { type: description.type, sdp: filterSdp(description.sdp) };
      }
      await connection.pc.setRemoteDescription(description);
      if (peer !== connection) return;
      for (const candidate of connection.remoteCandidates.splice(0)) {
        await connection.pc.addIceCandidate(candidate);
      }
    }

    async function prepare() {
      if (!isHost() || !canPrepare() || peer || clock() < retryAt) return;
      if (typeof getPeerConstructor() !== 'function') {
        retryAt = Infinity;
        log('direct skipped', { reason: 'WebRTC unavailable' });
        return;
      }
      let connection;
      try {
        connection = createPeer(`${Date.now().toString(36)}-${++attemptSequence}`);
        bindChannel(connection, connection.pc.createDataChannel(channelLabel, { ordered: true }));
        const offer = await connection.pc.createOffer();
        if (peer !== connection) return;
        await connection.pc.setLocalDescription(offer);
        signalDescription(connection, 'offer', offer);
      } catch (error) {
        if (connection && peer === connection) abort(String(error.message || error));
        else if (!connection) {
          retryAt = clock() + retryDelay;
          retryDelay = Math.min(30000, retryDelay * 2);
          log('direct skipped', { reason: String(error.message || error) });
        }
      }
    }

    async function handleSignal(message) {
      if (typeof message.id !== 'string' || message.id.length > 96) return;
      if (message.action === 'offer') {
        if (isHost()) return;
        if (!canPrepare() || typeof getPeerConstructor() !== 'function') {
          signal(message, 'cancel', { reason: 'local transport unavailable' });
          return;
        }
        if (peer?.id === message.id) return;
        if (peer) abort('superseded by new offer', false);
        let connection;
        try {
          connection = createPeer(message.id);
          await setRemoteDescription(connection, message.description);
          if (peer !== connection) return;
          const answer = await connection.pc.createAnswer();
          if (peer !== connection) return;
          await connection.pc.setLocalDescription(answer);
          signalDescription(connection, 'answer', answer);
        } catch (error) {
          if (connection && peer === connection) abort(String(error.message || error));
          else if (!connection) signal(message, 'cancel', { reason: String(error.message || error) });
        }
        return;
      }
      const connection = peer;
      if (!connection || connection.id !== message.id) return;
      try {
        if (message.action === 'answer' && isHost()) {
          retryingUnavailable = false;
          connection.directCommit = message.directCommit === true;
          await setRemoteDescription(connection, message.description);
        } else if (message.action === 'candidates' && Array.isArray(message.candidates) && message.candidates.length <= 64) {
          for (const candidate of message.candidates) {
            if (peer !== connection) return;
            if (typeof candidate?.candidate === 'string') {
              const type = candidateType(candidate);
              if (!allowCandidate(type)) continue;
              if (type) connection.remoteCandidateTypes.add(type);
            }
            if (connection.pc.remoteDescription) await connection.pc.addIceCandidate(candidate);
            else if (connection.remoteCandidates.length < 64) connection.remoteCandidates.push(candidate);
          }
        } else if (message.action === 'ping') {
          signal(connection, 'pong', { pingId: message.pingId });
        } else if (message.action === 'pong') {
          recordPong(connection, 'relay', message.pingId);
        } else if (message.action === 'measured' && typeof message.faster === 'boolean') {
          connection.remoteMeasured = message.faster;
          considerUpgrade(connection);
        } else if (message.action === 'prepare' && !isHost() && connection.phase === 'probing') {
          if (!canPrepare() || connection.channel?.readyState !== 'open') {
            abort('preparation no longer available');
            return;
          }
          if (!canUpgrade()) {
            signal(connection, 'defer');
            return;
          }
          connection.phase = 'prepared';
          onSwitchStart();
          setConnectionTimeout(connection, () => {
            if (['preparing', 'prepared', 'committing'].includes(connection.phase)) fallback('switch timed out');
          }, 7000);
          signal(connection, 'prepared');
        } else if (message.action === 'defer' && isHost() && connection.phase === 'preparing') {
          clearConnectionTimeout(connection);
          connection.phase = 'probing';
          flush();
          onSwitchReady();
          onSettled();
        } else if (message.action === 'prepared' && isHost() && connection.phase === 'preparing') {
          if (!canUpgrade()) { abort('switch no longer available'); return; }
          connection.phase = 'committing';
          if (!connection.directCommit) signal(connection, 'commit');
          else if (!sendDirect(connection, { action: 'commit' })) fallback('commit failed');
        } else if (message.action === 'commit') {
          handleCommit(connection);
        } else if (message.action === 'fallback') {
          if (connection.phase !== 'fallback') {
            connection.phase = 'fallback';
            connection.fallbackReason = message.reason;
            onSwitchStart();
          }
          signal(connection, 'fallback.ack');
          finishFallback(connection);
        } else if (message.action === 'fallback.ack') {
          finishFallback(connection);
        } else if (message.action === 'cancel') {
          if (active() || connection.phase === 'committing') fallback('peer cancelled direct transport');
          else abort(message.reason || 'peer declined', false);
        }
      } catch (error) {
        if (peer === connection) fallback(String(error.message || error));
      }
    }

    return {
      prepare, send, active, switching, fallback,
      getDirectType: () => active() ? peer.directType : 'unknown',
      nudge() {
        if (peer?.phase === 'probing') considerUpgrade(peer, !isHost() && canUpgrade());
        else if (!peer) void prepare();
      },
      relayConnected() {
        if (!reportRelayOnConnect) return;
        reportRelayOnConnect = false;
        logSwitch('SERVER', { reason: 'relay room reconnected' });
      },
      receiveRelay(payload) {
        if (payload?.type === signalType) { void handleSignal(payload); return; }
        if (!active() && peer?.phase !== 'committing') {
          recordData(payload);
          receive(payload);
        }
      },
      reset() {
        if (active() || ['committing', 'fallback'].includes(peer?.phase)) reportRelayOnConnect = true;
        closePeer();
        queued = [];
        lastDataConnection = null;
        lastDataPayload = null;
        retryAt = 0;
        retryDelay = 10000;
        retryingUnavailable = false;
      }
    };
  }

  function validUrl(value) {
    const match = /^stuns?:(\[[\da-f:.]+\]|[a-z\d.-]+)(?::(\d+))?$/i.exec(value);
    if (!match) return false;
    const [, host, port] = match;
    if (port && (+port === 0 || +port > 65535)) return false;
    if (!host.startsWith('[')) {
      const domain = host.replace(/\.$/, '');
      if (domain.length > 253 || domain.split('.').some(label =>
        !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return false;
      // URL also accepts abbreviated and non-decimal IPv4 forms.
      if (/^[\d.]+$/.test(domain) && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain)) return false;
    }
    try {
      const address = value.slice(value.indexOf(':') + 1);
      const { hostname } = new URL('http://' + address);
      return !!hostname && (!/^[\d.]+$/.test(hostname) || hostname === host);
    } catch {
      return false;
    }
  }

  function parseStunUrls(input) {
    const list = Array.isArray(input) ? input : [input];
    return list.flatMap(value => typeof value === 'string' ? value.split(',') : [])
      .map(value => value.trim()).filter(validUrl);
  }

  function createIceServers(input) {
    const urls = parseStunUrls(input);
    return urls.length ? [{ urls: urls.length === 1 ? urls[0] : urls }] : [];
  }

  function createConsoleLogger(prefix = '[h5-rtc-transport]') {
    return {
      onEvent(event, details) { console.log(prefix, event, details); },
      onSwitch(route, details) { console.log(prefix, 'switched to', route, details); }
    };
  }

  exports.createConsoleLogger = createConsoleLogger;
  exports.createDirectTransport = createDirectTransport;
  exports.createIceServers = createIceServers;
  exports.parseStunUrls = parseStunUrls;

}));
