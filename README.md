# h5-rtc-transport

[简体中文](./README.zh-CN.md) · MIT · Zero runtime dependencies

Start on an existing ordered relay, measure both paths, then switch to an ordered WebRTC DataChannel when latency permits. Keep the relay connected for signaling and fallback. The package provides no room service, authentication, or default STUN servers.

## Integration

`npm install h5-rtc-transport` • ESM, CommonJS (`require('h5-rtc-transport')`) and a classic browser script (`dist/index.umd.js`, global `H5RtcTransport`). Type declarations use the DOM library.

Use one instance per pair and exactly one host. The example assumes an authenticated, paired WebSocket that forwards JSON only to the other endpoint. Validate incoming application messages before using them. Route every outbound application message through `transport.send(payload)`.

~~~js
import { createDirectTransport, createIceServers } from 'h5-rtc-transport';

export function connect(socket, host, receive, stunUrls) {
  const transport = createDirectTransport({
    isHost: () => host,
    canUpgrade: () => socket.readyState === WebSocket.OPEN,
    iceServers: createIceServers(stunUrls),
    sendRelay(payload, critical, onSent) {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(payload));
      onSent?.();
      return true;
    },
    receive,
    onFallbackTimeout: () => socket.close()
  });

  socket.onmessage = event => transport.receiveRelay(JSON.parse(event.data));
  const timer = setInterval(() => transport.prepare(), 1000);
  socket.onclose = () => {
    clearInterval(timer);
    transport.reset();
  };
  transport.prepare();
  return transport;
}
~~~

## createDirectTransport(options)

Required callbacks

- `isHost()` selects the initiator. `canUpgrade()` gates switching. Both return booleans.
- `sendRelay(payload, critical, onSent)` returns whether the relay accepted the message. Invoke `onSent?.()` once on actual submission to the socket, including after any queueing. Signals may arrive with only the payload argument. Preserve ordering across signals and data, including critical data.
- `receive(payload)` handles application data from either path. Use JSON-serializable payloads. Reserve the configured signaling type.

Optional settings

| Option | Default and behavior |
| --- | --- |
| `canPrepare()` | Defaults to `canUpgrade`. Allow probing while a switch would be inconvenient. |
| `signalType`, `channelLabel` | `lan.signal`, `direct`. Use matching settings at both ends. |
| `iceServers`, `allowHostCandidates` | `[]`, `true`. False strips host and mDNS candidate lines from SDP and trickled candidates in both directions. Server-reflexive candidates flush immediately after signaling the description. |
| `peerConnection`, `now()` | Constructor resolved from the global at connection time. Clock in ms defaults to the current `performance.now()` or `Date.now()`. |
| `getRelayRtt()`, `sendDelay` | Optional initial relay RTT in ms (default null). Artificial direct data and probe delay in ms (default 0). |
| `getReplaceKey(payload, critical)` | Default null. A non-null key replaces the older noncritical queued item with that key at the tail. Critical items never coalesce. |
| `maxQueueSize` | 128 messages during a switch. Overflow returns false. |
| `shouldDropOnBackpressure(payload, critical)` | Defaults to noncritical messages with a replacement key. Return false to coalesce only during switches. |
| `replaceableBufferLimit`, `maxBufferedAmount` | 0 and 262144 bytes. Above the first limit check the drop policy before scheduling and again before sending. Exceeding the second on transmission triggers fallback. |
| `logger` | null (silent). Optional `onEvent(event, details)` and `onSwitch(route, details)` with LAN, STUN, P2P or SERVER. |

Event hooks default to no-ops.

- `onSwitchStart()` marks a switch barrier. `onRouteChange(route, rttMs)` reports direct or relay with a mean RTT or null. `onSwitchReady()` follows queue release. `onSettled()` also runs on abort or deferral.
- `onFallbackTimeout()` should reconnect the relay and reset the pair. An unacknowledged fallback keeps the queue blocked.
- `isDataPayload(payload)` defaults to false. For matching sends and receives, `onDataRoute(route, payload)` reports server, lan, stun or unknown. Asynchronous stats can report the last matching payload again on the same active connection. Use this for classification, not counting.

### Instance methods

- `prepare()` returns a promise for starting negotiation. Call periodically on the host for retries. `nudge()` reevaluates readiness or initiates preparation.
- `send(payload, critical = false, onSent?)` returns acceptance, not delivery. Deferred sends can still be dropped. Only actual submissions invoke the callback. Provide application acknowledgments for delivery guarantees.
- `receiveRelay(payload)` consumes parsed relay packets, including signals. `active()` and `switching()` return booleans.
- `getDirectType()` returns lan for two selected host candidates, stun for a selected server-reflexive candidate or a peer-reflexive candidate with observed server-reflexive evidence, otherwise unknown (including inactive). This describes ICE evidence, not physical network location.
- `fallback(reason?)` requests relay recovery or cancels preparation. `reset()` closes the peer, discards queued messages and resets backoff. After reconnecting, `relayConnected()` logs a pending relay return once.

## Timing and ordering

A fast upgrade needs at least two direct samples and a relay estimate with `direct + 40 <= relay` and `direct * 2 <= relay` (ms). The normal limit is `direct <= relay + 15`. A modern host may decide after two direct samples and a known relay RTT. With a legacy answer lacking `directCommit: true`, both peers measure both paths (normally three samples each, fast path requires a measured relay sample). The host waits for peer approval.

Ordered relay markers `prepare` and `prepared` drain previous traffic. A busy peer can reply `defer`. Commit travels over the channel or, for legacy answers, the relay. The receipt travels over the channel. Setup and initial probing each allow 8 s, switching 7 s. Active links probe every second and fall back after 8 s of silence. Fallback sends immediately and retries three times at 1.5 s intervals. Without acknowledgment the timeout hook runs at 6 s.

Failed attempts back off for 10, 20 then 30 s maximum. A remote `local transport unavailable` cancellation gets one 2 s retry, then at least 10 s. Activation sets the next fallback delay to 2 s. Reset restores the initial 10 s failure delay.

## Utilities and development

`parseStunUrls(input)` accepts CSV or an array, trims whitespace and preserves valid `stun:` and `stuns:` entries in order. Use DNS names, IPv4 or bracketed IPv6 with an optional port (1–65535). TURN, disabled values and malformed addresses are discarded. `createIceServers(input)` returns `[]`, `[{ urls: string }]` or `[{ urls: string[] }]`. Passing raw ICE configuration bypasses this filter. Inject `createConsoleLogger(prefix = '[h5-rtc-transport]')` for diagnostics.

With Node 16.20.2, run `npm ci` once. `npm run build` bundles all formats with Rollup 3. `npm test` rebuilds and runs offline Node assertions using simulated peers and a virtual clock. Real network reachability depends on browser and NAT behavior.
