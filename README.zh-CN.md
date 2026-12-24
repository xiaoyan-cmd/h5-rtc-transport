# h5-rtc-transport

[English](./README.md) · MIT · 零运行时依赖

先使用已有的有序中转连接，测量两条链路的延迟，条件合适时切到有序 WebRTC DataChannel。直连期间保持中转在线，用于信令和回退。房间、鉴权与 STUN 服务器由接入方提供。

## 接入

安装命令为 `npm install h5-rtc-transport`。支持 ESM、CommonJS（`require('h5-rtc-transport')`）和浏览器普通脚本（`dist/index.umd.js`，全局对象 `H5RtcTransport`）。类型声明依赖 DOM 类型库。

每对连接使用一个实例，双方中恰有一端为主端。以下示例假设 WebSocket 已鉴权和配对，JSON 只转发到对端。请在使用业务数据前校验内容，所有出站业务消息都通过 `transport.send(payload)` 发送。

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

必需回调

- `isHost()` 决定谁发起连接，`canUpgrade()` 判断当前能否切路，均返回布尔值。
- `sendRelay(payload, critical, onSent)` 返回中转是否接受消息。实际交给套接字时调用一次 `onSent?.()`，自行排队时也要等到真正发送。信令可能只传第一个参数。信令与业务消息必须保持有序，关键消息也不能插队。
- `receive(payload)` 接收任一路径的业务消息。使用可 JSON 序列化的数据，保留约定的信令类型。

可选配置

| 选项 | 默认值与行为 |
| --- | --- |
| `canPrepare()` | 默认复用 `canUpgrade`，可单独允许在暂不便切路时预先测速。 |
| `signalType`、`channelLabel` | 分别为 `lan.signal`、`direct`，两端保持一致。 |
| `iceServers`、`allowHostCandidates` | 分别为 `[]`、`true`。设为 false 时双向过滤 SDP 候选行及增量候选中的 host 和 mDNS。描述已发出后，收到本地 srflx 候选立即发出。 |
| `peerConnection`、`now()` | 默认建连时读取全局构造器，每次取毫秒时钟时读取当前 `performance.now()`，不可用时使用 `Date.now()`。 |
| `getRelayRtt()`、`sendDelay` | 中转初始往返时间默认 null，直连业务消息及探测包的模拟延时默认 0，单位毫秒。 |
| `getReplaceKey(payload, critical)` | 默认 null。非空键让切路队列中同键的旧非关键消息被替换，新消息排在队尾。关键消息不合并。 |
| `maxQueueSize` | 切路最多缓存 128 条，超限返回 false。 |
| `shouldDropOnBackpressure(payload, critical)` | 默认丢弃带替换键的非关键消息。返回 false 可只做切路去重。 |
| `replaceableBufferLimit`、`maxBufferedAmount` | 分别为 0 和 262144 字节。超过前者时，在安排延时和实际发送前检查丢弃策略。实际发送时超过后者触发回退。 |
| `logger` | 默认 null，静默运行。可提供 `onEvent(event, details)` 和 `onSwitch(route, details)`，日志路由为 LAN、STUN、P2P 或 SERVER。 |

以下事件默认不做处理。

- `onSwitchStart()` 标记切路开始。`onRouteChange(route, rttMs)` 返回 direct 或 relay 和平均往返时间，未知时为 null。队列释放后触发 `onSwitchReady()`，中止或推迟时也会触发 `onSettled()`。
- `onFallbackTimeout()` 应由接入方负责重连和重置。未确认的回退会保持队列阻塞。
- `isDataPayload(payload)` 默认返回 false。匹配的发送与接收通过 `onDataRoute(route, payload)` 报告 server、lan、stun 或 unknown。同一活动连接的异步统计可能再次报告最后一条匹配消息，适合记录链路类型，不能直接用作计数器。

### 实例方法

- `prepare()` 返回启动协商的 Promise，主端定期调用以驱动重试。`nudge()` 重新检查切换条件或尝试建连。
- `send(payload, critical = false, onSent?)` 返回是否接受本次发送。延时消息仍可能被丢弃，只有实际提交发送才回调。需要到达保证时请实现应用层确认。
- `receiveRelay(payload)` 接收已解析的中转消息，包含信令。`active()` 和 `switching()` 分别判断直连是否生效、是否正在切路。
- `getDirectType()` 在选中双方 host 候选时返回 lan，选中 srflx 或选中 prflx 且观察到 srflx 时返回 stun，其余情况（含未激活）返回 unknown。该分类只能描述 ICE 证据，无法确定物理网络位置。
- `fallback(reason?)` 请求回退或取消准备。`reset()` 关闭连接、清空队列并重置退避。中转重连后调用 `relayConnected()` 可补记一次待报告的中转日志。

## 时序和顺序保证

快速升级至少需要两次直连采样，且满足 `direct + 40 <= relay` 和 `direct * 2 <= relay`（毫秒）。常规门槛为 `direct <= relay + 15`。新版主端在两次直连采样且已知中转往返时间后即可判断。旧端应答缺少 `directCommit: true` 时，双方均对两路测速，常规各采三次，快速通道至少要有一次实测中转样本。主端等待对端同意。

通过有序中转的 `prepare` 和 `prepared` 排空先前消息，对端忙时可回复 `defer`。提交走直连，旧端走中转，回执均走直连。建连和初始探测分别限时 8 秒，切路限时 7 秒。激活后每秒探测，静默 8 秒触发回退。回退请求立即发送，之后每 1.5 秒重发，共重发三次。到第 6 秒仍无确认则调用超时回调。

常规失败退避依次为 10、20、30 秒，封顶 30 秒。收到对端 `local transport unavailable` 时首次 2 秒快试，连续拒绝至少等待 10 秒。成功激活后下次回退从 2 秒开始，重置后恢复初始 10 秒失败退避。

## 工具与开发

`parseStunUrls(input)` 接受逗号分隔字符串或数组，去掉首尾空白，按顺序保留合法的 `stun:`、`stuns:` 地址。支持域名、IPv4、方括号 IPv6 和可选端口（1–65535）。过滤 TURN、停用值及畸形地址。`createIceServers(input)` 返回 `[]`、`[{ urls: string }]` 或 `[{ urls: string[] }]`。直接传原始 ICE 配置会绕过此过滤。需要诊断时注入 `createConsoleLogger(prefix = '[h5-rtc-transport]')`。

使用 Node 16.20.2，首次运行 `npm ci` 安装开发依赖。`npm run build` 通过 Rollup 3 构建全部格式。`npm test` 重新构建后使用模拟端点和虚拟时钟执行离线 Node 断言。实际网络可达性受浏览器及 NAT 环境影响。
