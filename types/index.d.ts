export as namespace H5RtcTransport;

export type StunInput = string | readonly string[] | null | false | 0;
export type Route = 'direct' | 'relay';
export type DirectType = 'lan' | 'stun' | 'unknown';
export type DataRoute = DirectType | 'server';
export type LogRoute = 'LAN' | 'STUN' | 'P2P' | 'SERVER';

export type Signal = { type: string; id: string } & (
  | { action: 'offer'; description: RTCSessionDescriptionInit }
  | { action: 'answer'; description: RTCSessionDescriptionInit; directCommit?: boolean }
  | { action: 'candidates'; candidates: RTCIceCandidateInit[] }
  | { action: 'ping' | 'pong'; pingId: number }
  | { action: 'measured'; faster: boolean }
  | { action: 'prepare' | 'defer' | 'prepared' | 'commit' | 'fallback.ack' }
  | { action: 'fallback' | 'cancel'; reason: string }
);

export interface Logger {
  onEvent?(event: string, details: Record<string, unknown>): void;
  onSwitch?(route: LogRoute, details: Record<string, unknown>): void;
}

export interface TransportOptions<Payload = unknown> {
  sendRelay(payload: Payload | Signal, critical?: boolean, onSent?: () => void): boolean;
  receive(payload: Payload): void;
  isHost(): boolean;
  canUpgrade(): boolean;
  canPrepare?(): boolean;
  onRouteChange?(route: Route, rttMs: number | null): void;
  onSwitchStart?(): void;
  onSwitchReady?(): void;
  onFallbackTimeout?(): void;
  onSettled?(): void;
  isDataPayload?(payload: Payload): boolean;
  onDataRoute?(route: DataRoute, payload: Payload): void;
  getReplaceKey?(payload: Payload, critical: boolean): unknown;
  shouldDropOnBackpressure?(payload: Payload, critical: boolean): boolean;
  replaceableBufferLimit?: number;
  maxQueueSize?: number;
  maxBufferedAmount?: number;
  signalType?: string;
  channelLabel?: string;
  iceServers?: RTCIceServer[];
  allowHostCandidates?: boolean;
  getRelayRtt?(): number | null;
  sendDelay?: number;
  logger?: Logger | null;
  peerConnection?: typeof RTCPeerConnection;
  now?: () => number;
}

export interface DirectTransport<Payload = unknown> {
  prepare(): Promise<void>;
  send(payload: Payload, critical?: boolean, onSent?: () => void): boolean;
  active(): boolean;
  switching(): boolean;
  getDirectType(): DirectType;
  fallback(reason?: string): void;
  nudge(): void;
  relayConnected(): void;
  receiveRelay(payload: Payload | Signal): void;
  reset(): void;
}

export function createDirectTransport<Payload = unknown>(options: TransportOptions<Payload>): DirectTransport<Payload>;
export function parseStunUrls(input?: StunInput): string[];
export function createIceServers(input?: StunInput): { urls: string | string[] }[];
export function createConsoleLogger(prefix?: string): Required<Logger>;
