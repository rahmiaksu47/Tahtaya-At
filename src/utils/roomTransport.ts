import type Peer from 'peerjs';
import type { DataConnection } from 'peerjs';
import type { PeerMessage } from '../types/protocol';

export type TransportMode = 'meb-ws' | 'meb-https' | 'peerjs-p2p';

export interface RoomTransportEvents {
  onReady?: (mode: TransportMode) => void;
  onPeerConnected?: (mode: TransportMode) => void;
  onPeerDisconnected?: () => void;
  onReconnecting?: (attempt: number, mode: TransportMode) => void;
  onReconnected?: (mode: TransportMode) => void;
  onMessage: (msg: PeerMessage) => void;
  onError?: (code: string, message: string) => void;
  onTransportModeChange?: (mode: TransportMode) => void;
}

interface TransportOptions {
  pin: string;
  role: 'tahta' | 'kumanda';
  events: RoomTransportEvents;
}

interface InternalKeepalivePacket {
  __keepalive: 'ping' | 'pong';
  ts: number;
}

interface NetworkInformationLike extends EventTarget {
  type?: string;
  effectiveType?: string;
}

const DROPPABLE_TYPES = new Set(['CAMERA_FRAME', 'LASER_MOVE', 'MOUSE_MOVE']);
const MAX_PENDING_OUTBOUND = 120;
const WS_PING_INTERVAL_MS = 10000;
const WS_ZOMBIE_TIMEOUT_MS = 24000;
const PEER_KEEPALIVE_INTERVAL_MS = 10000;
const PEER_KEEPALIVE_TIMEOUT_MS = 24000;
const MAX_PEER_RECONNECT_ATTEMPTS = 8;

const DEFAULT_FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  // Multi-region low-latency STUN servers
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
      'stun:global.stun.twilio.com:3478',
    ],
  },
  // Mobile 4G/5G CGNAT & Symmetric NAT TURN relays (UDP + TCP 80 + TCP 443 + TLS 443)
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:80?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turns:openrelay.metered.ca:443?transport=tcp',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

function computeBackoffMs(attempt: number, baseMs = 800, maxMs = 10000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(1.8, Math.max(0, attempt - 1)));
  const jitter = Math.round(exp * (0.15 + Math.random() * 0.25));
  return Math.min(maxMs, Math.round(exp + jitter));
}

function isInternalKeepalive(raw: unknown): raw is InternalKeepalivePacket {
  return (
    Boolean(raw) &&
    typeof raw === 'object' &&
    '__keepalive' in (raw as Record<string, unknown>) &&
    ((raw as Record<string, unknown>).__keepalive === 'ping' ||
      (raw as Record<string, unknown>).__keepalive === 'pong')
  );
}

/**
 * Triple-Layer Mobile-Resilient & MEB Firewall-Safe Room Transport:
 * 1. Same-origin WebSocket Relay (/ws/room over HTTPS/WSS Port 443) with 10s heartbeat,
 *    zombie-socket watchdog, and automatic jittered-backoff reconnection.
 * 2. Automatic Pure-HTTPS Long-Polling Fallback (/api/room/*) with retryable batch queue
 *    and periodic background WSS re-upgrade.
 * 3. Optimized WebRTC PeerJS Fallback with STUN + TCP/TLS-443 TURN relay pool,
 *    automatic `iceTransportPolicy: 'relay'` escalation on Symmetric NAT,
 *    `RTCPeerConnection.restartIce()`, DataChannel keepalive, and exponential-backoff auto-reconnect.
 */
export class RoomTransportClient {
  private readonly pin: string;
  private readonly role: 'tahta' | 'kumanda';
  private readonly clientId: string;
  private readonly events: RoomTransportEvents;

  private mode: TransportMode = 'meb-ws';
  private destroyed = false;
  private hasEmittedReady = false;
  private peerCurrentlyConnected = false;
  private isCurrentlyReconnecting = false;
  private reconnectAttempt = 0;

  // Outbound queue for non-droppable messages during brief disconnects/handoffs
  private pendingOutboundQueue: PeerMessage[] = [];

  // WebSocket state
  private ws: WebSocket | null = null;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
  private wsLastActivityAt = 0;
  private wsConsecutiveFailures = 0;

  // Pure-HTTPS Long-Polling state
  private pollAbort: AbortController | null = null;
  private isPolling = false;
  private httpSendQueue: PeerMessage[] = [];
  private httpFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private isFlushingHttp = false;
  private httpFlushWaiters: Array<() => void> = [];
  private httpPollErrorCount = 0;
  private httpSendRetryCount = 0;

  // WebRTC / PeerJS state
  private peer: Peer | null = null;
  private peerConn: DataConnection | null = null;
  private peerReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private peerSignalingReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private peerKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private peerIceRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private peerLastPongAt = 0;
  private peerIceFailureCount = 0;
  private forceTurnRelayOnly = false;
  private cachedIceServers: RTCIceServer[] | null = null;

  // Mobile OS network & visibility lifecycle bindings
  private lifecycleBound = false;

  constructor(options: TransportOptions) {
    this.pin = options.pin;
    this.role = options.role;
    this.events = options.events;
    this.clientId = `${options.role}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  public getMode(): TransportMode {
    return this.mode;
  }

  public getBufferedAmount(): number {
    if (this.mode === 'meb-ws' && this.ws) {
      return this.ws.bufferedAmount;
    }
    if (this.mode === 'meb-https') {
      return this.httpSendQueue.length * 64 * 1024;
    }
    if (this.mode === 'peerjs-p2p' && this.peerConn) {
      const dc = (this.peerConn as unknown as { dataChannel?: RTCDataChannel })?.dataChannel;
      return dc?.bufferedAmount || 0;
    }
    return 0;
  }

  public async start(): Promise<void> {
    if (this.destroyed) return;
    this.bindMobileLifecycleEvents();

    const relayAvailable = await this.probeSameOriginRelay();
    if (this.destroyed) return;

    if (relayAvailable) {
      await this.connectWebSocketWithFallback();
    } else {
      await this.connectPeerJsFallback();
    }
  }

  /**
   * Manually trigger an immediate recovery check (e.g., on user tap or network change)
   */
  public reconnectNow(): void {
    if (this.destroyed) return;
    this.handleMobileNetworkResume('manual');
  }

  private setMode(next: TransportMode) {
    if (this.mode !== next) {
      this.mode = next;
      this.events.onTransportModeChange?.(next);
    }
  }

  private markReconnecting(mode: TransportMode) {
    this.reconnectAttempt += 1;
    this.isCurrentlyReconnecting = true;
    this.events.onReconnecting?.(this.reconnectAttempt, mode);
  }

  private markRecovered(mode: TransportMode) {
    const wasReconnecting = this.isCurrentlyReconnecting;
    this.isCurrentlyReconnecting = false;
    this.reconnectAttempt = 0;
    this.wsConsecutiveFailures = 0;
    this.httpPollErrorCount = 0;
    this.peerIceFailureCount = 0;

    if (wasReconnecting) {
      this.events.onReconnected?.(mode);
    }
    this.flushPendingOutboundQueue();
  }

  private enqueuePendingOutbound(msg: PeerMessage) {
    if (DROPPABLE_TYPES.has(msg.type)) {
      return;
    }
    if (this.pendingOutboundQueue.length >= MAX_PENDING_OUTBOUND) {
      this.pendingOutboundQueue.shift();
    }
    this.pendingOutboundQueue.push(msg);
  }

  private flushPendingOutboundQueue() {
    if (this.destroyed || this.pendingOutboundQueue.length === 0) return;
    const queued = this.pendingOutboundQueue.splice(0, this.pendingOutboundQueue.length);
    for (const item of queued) {
      this.send(item);
    }
  }

  // Mobile OS lifecycle hooks: 4G↔Wi-Fi handoff, offline→online recovery, screen unlock
  private bindMobileLifecycleEvents() {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;

    window.addEventListener('online', this.onWindowOnline);
    window.addEventListener('offline', this.onWindowOffline);
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    const navConn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    if (navConn && typeof navConn.addEventListener === 'function') {
      navConn.addEventListener('change', this.onNetworkTypeChange);
    }
  }

  private unbindMobileLifecycleEvents() {
    if (!this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = false;

    window.removeEventListener('online', this.onWindowOnline);
    window.removeEventListener('offline', this.onWindowOffline);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);

    const navConn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    if (navConn && typeof navConn.removeEventListener === 'function') {
      navConn.removeEventListener('change', this.onNetworkTypeChange);
    }
  }

  private onWindowOnline = () => {
    this.handleMobileNetworkResume('online');
  };

  private onWindowOffline = () => {
    if (this.destroyed || !this.hasEmittedReady) return;
    this.markReconnecting(this.mode);
  };

  private onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      this.handleMobileNetworkResume('visibility');
    }
  };

  private onNetworkTypeChange = () => {
    // Switching between Wi-Fi and 4G/5G invalidates NAT bindings — recover proactively
    this.handleMobileNetworkResume('network-change');
  };

  private handleMobileNetworkResume(reason: 'online' | 'visibility' | 'network-change' | 'manual') {
    if (this.destroyed || !this.hasEmittedReady) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    if (this.mode === 'meb-ws') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.clearWsReconnectTimer();
        this.connectWebSocketWithFallback(true);
      } else {
        // Send immediate ping probe to verify socket survived sleep/handoff
        const staleMs = Date.now() - this.wsLastActivityAt;
        if (reason === 'network-change' || staleMs > 12000) {
          try {
            this.ws.send(JSON.stringify({ type: '__PING__', probe: reason }));
          } catch {
            this.forceCloseAndRecoverWs();
          }
        }
      }
      return;
    }

    if (this.mode === 'meb-https') {
      // Abort any stalled long-poll from the old network interface so it immediately re-polls
      if (this.pollAbort) {
        try {
          this.pollAbort.abort();
        } catch {
          // safe
        }
      }
      if (!this.isPolling) {
        this.startHttpsPolling(true);
      } else {
        this.scheduleHttpFlush();
      }
      // On fresh network/online resume, try upgrading back to fast WSS
      if (reason === 'online' || reason === 'network-change' || reason === 'manual') {
        this.scheduleWebSocketUpgradeAttempt(1200);
      }
      return;
    }

    if (this.mode === 'peerjs-p2p') {
      if (!this.peer || this.peer.destroyed) {
        this.connectPeerJsFallback(true);
        return;
      }
      if (this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          this.schedulePeerFullReconnect();
        }
      }
      if (this.peerConn) {
        const pc = this.getPeerConnection(this.peerConn);
        if (
          pc &&
          (reason === 'network-change' ||
            pc.iceConnectionState === 'disconnected' ||
            pc.iceConnectionState === 'failed' ||
            pc.connectionState === 'disconnected' ||
            pc.connectionState === 'failed')
        ) {
          this.triggerIceRestartOrReconnect(this.peerConn);
        } else if (this.peerConn.open) {
          this.sendPeerKeepalivePing();
        } else if (this.role === 'kumanda') {
          this.schedulePeerDataReconnect();
        }
      } else if (this.role === 'kumanda') {
        this.schedulePeerDataReconnect();
      }
    }
  }

  private async probeSameOriginRelay(): Promise<boolean> {
    if (typeof window === 'undefined') return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch('/api/health', {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { ok?: boolean };
      return Boolean(data?.ok);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchOptimizedIceConfig(forceRelay: boolean): Promise<RTCConfiguration> {
    let iceServers = this.cachedIceServers;

    if (!iceServers && typeof window !== 'undefined') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch('/api/ice-servers', {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; iceServers?: RTCIceServer[] };
          if (data?.ok && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
            iceServers = data.iceServers;
            this.cachedIceServers = iceServers;
          }
        }
      } catch {
        // Static hosting or offline -> use built-in STUN + TCP/TLS-443 TURN fallback pool
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      iceServers: iceServers && iceServers.length > 0 ? iceServers : DEFAULT_FALLBACK_ICE_SERVERS,
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      iceTransportPolicy: forceRelay ? 'relay' : 'all',
    };
  }

  private clearWsReconnectTimer() {
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
  }

  private clearWsUpgradeTimer() {
    if (this.wsUpgradeTimer) {
      clearTimeout(this.wsUpgradeTimer);
      this.wsUpgradeTimer = null;
    }
  }

  private forceCloseAndRecoverWs() {
    if (this.destroyed) return;
    this.cleanupWebSocket(false);
    if (this.hasEmittedReady) {
      this.scheduleWsRecovery();
    }
  }

  private scheduleWsRecovery() {
    if (this.destroyed || this.wsReconnectTimer) return;
    this.wsConsecutiveFailures += 1;
    this.markReconnecting('meb-ws');

    // First attempt: fast WS reconnect (survives brief 4G cell handoff while keeping low latency)
    if (this.wsConsecutiveFailures <= 2) {
      const delay = computeBackoffMs(this.wsConsecutiveFailures, 600, 3500);
      this.wsReconnectTimer = setTimeout(() => {
        this.wsReconnectTimer = null;
        if (!this.destroyed) {
          this.connectWebSocketWithFallback(true);
        }
      }, delay);
      return;
    }

    // If WSS keeps failing (e.g. MEB proxy stripping upgrades), seamlessly switch to Pure-HTTPS polling
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      if (!this.destroyed) {
        this.startHttpsPolling(true);
      }
    }, 400);
  }

  private scheduleWebSocketUpgradeAttempt(delayMs = 25000) {
    if (this.destroyed || this.mode !== 'meb-https') return;
    this.clearWsUpgradeTimer();
    this.wsUpgradeTimer = setTimeout(async () => {
      this.wsUpgradeTimer = null;
      if (this.destroyed || this.mode !== 'meb-https') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      // Quietly try re-establishing WSS; if it succeeds, stop HTTPS polling
      await this.connectWebSocketWithFallback(true, true);
    }, delayMs);
  }

  private async connectWebSocketWithFallback(isReconnect = false, isBackgroundUpgrade = false): Promise<void> {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/room?pin=${encodeURIComponent(this.pin)}&role=${this.role}&clientId=${encodeURIComponent(this.clientId)}`;

    return new Promise<void>((resolve) => {
      let settled = false;
      let handshakeDone = false;

      const handleFallback = () => {
        if (this.destroyed || settled) return;
        settled = true;
        this.cleanupWebSocket(false);

        if (isBackgroundUpgrade) {
          // Background upgrade failed -> stay on healthy HTTPS polling and retry later
          this.scheduleWebSocketUpgradeAttempt(45000);
          resolve();
          return;
        }

        if (isReconnect && this.wsConsecutiveFailures < 2) {
          this.scheduleWsRecovery();
          resolve();
          return;
        }

        this.startHttpsPolling(isReconnect).finally(resolve);
      };

      const handshakeTimer = setTimeout(() => {
        if (!handshakeDone) {
          handleFallback();
        }
      }, 3500);

      try {
        const ws = new WebSocket(wsUrl);
        this.ws = ws;
        this.wsLastActivityAt = Date.now();

        ws.onopen = () => {
          if (this.destroyed) {
            ws.close(1000, 'Destroyed');
            return;
          }
          this.wsLastActivityAt = Date.now();
          if (this.wsPingTimer) {
            clearInterval(this.wsPingTimer);
          }
          this.wsPingTimer = setInterval(() => {
            if (this.destroyed || ws !== this.ws) return;
            if (ws.readyState === WebSocket.OPEN) {
              // Zombie socket detection for silent 4G/5G carrier drops
              if (Date.now() - this.wsLastActivityAt > WS_ZOMBIE_TIMEOUT_MS) {
                this.forceCloseAndRecoverWs();
                return;
              }
              try {
                ws.send(JSON.stringify({ type: '__PING__', ts: Date.now() }));
              } catch {
                this.forceCloseAndRecoverWs();
              }
            }
          }, WS_PING_INTERVAL_MS);
        };

        ws.onmessage = (event) => {
          if (this.destroyed) return;
          this.wsLastActivityAt = Date.now();
          try {
            const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
            const msgType = String(parsed.type || '');

            if (msgType === '__PONG__') return;

            if (msgType === '__ROOM_ERROR__') {
              clearTimeout(handshakeTimer);
              handshakeDone = true;
              settled = true;
              const code = String(parsed.code || 'ROOM_ERROR');
              const message = String(parsed.message || 'Oda bağlantısı kurulamadı.');
              this.cleanupWebSocket(false);

              // If reconnecting after a brief drop and board is temporarily restarting, retry before failing
              if (isReconnect && code === 'BOARD_NOT_FOUND' && this.reconnectAttempt < 4) {
                this.scheduleWsRecovery();
                resolve();
                return;
              }

              this.isCurrentlyReconnecting = false;
              this.events.onError?.(code, message);
              resolve();
              return;
            }

            if (msgType === '__ROOM_READY__' || msgType === '__PEER_READY__') {
              clearTimeout(handshakeTimer);
              handshakeDone = true;

              // If upgrading from HTTPS polling, gracefully stop polling loop
              if (this.isPolling) {
                this.stopHttpsPollingLoop();
              }
              this.clearWsUpgradeTimer();
              this.setMode('meb-ws');

              if (!this.hasEmittedReady) {
                this.hasEmittedReady = true;
                this.events.onReady?.('meb-ws');
              } else {
                this.markRecovered('meb-ws');
              }

              if (msgType === '__ROOM_READY__' && parsed.remoteOnline && !this.peerCurrentlyConnected) {
                this.peerCurrentlyConnected = true;
                this.events.onPeerConnected?.('meb-ws');
              }
              if (!settled) {
                settled = true;
                resolve();
              }
              return;
            }

            if (msgType === '__REMOTE_CONNECTED__') {
              if (!this.peerCurrentlyConnected) {
                this.peerCurrentlyConnected = true;
                this.events.onPeerConnected?.(this.mode);
              }
              return;
            }

            if (msgType === '__REMOTE_DISCONNECTED__' || msgType === '__BOARD_DISCONNECTED__') {
              this.peerCurrentlyConnected = false;
              this.isCurrentlyReconnecting = false;
              this.events.onPeerDisconnected?.();
              return;
            }

            this.events.onMessage(parsed as unknown as PeerMessage);
          } catch {
            // ignore malformed JSON
          }
        };

        ws.onerror = () => {
          if (!handshakeDone) {
            clearTimeout(handshakeTimer);
            handleFallback();
          }
        };

        ws.onclose = () => {
          clearTimeout(handshakeTimer);
          if (this.wsPingTimer) {
            clearInterval(this.wsPingTimer);
            this.wsPingTimer = null;
          }
          if (this.destroyed || this.ws !== ws) return;
          this.ws = null;

          if (!handshakeDone) {
            handleFallback();
            return;
          }

          if (this.mode === 'meb-ws') {
            this.scheduleWsRecovery();
          }
        };
      } catch {
        clearTimeout(handshakeTimer);
        handleFallback();
      }
    });
  }

  private stopHttpsPollingLoop() {
    this.isPolling = false;
    if (this.pollAbort) {
      try {
        this.pollAbort.abort();
      } catch {
        // safe
      }
      this.pollAbort = null;
    }
  }

  private async startHttpsPolling(isReconnect = false): Promise<void> {
    if (this.destroyed || this.isPolling) return;

    try {
      const res = await fetch(`/api/room/${encodeURIComponent(this.pin)}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: this.role, clientId: this.clientId }),
      });

      const data = (await res.json()) as {
        ok?: boolean;
        code?: string;
        message?: string;
        remoteOnline?: boolean;
      };

      if (!res.ok || !data.ok) {
        if (isReconnect && data.code === 'BOARD_NOT_FOUND' && this.reconnectAttempt < 5) {
          this.markReconnecting('meb-https');
          const delay = computeBackoffMs(this.reconnectAttempt, 1200, 6000);
          this.wsReconnectTimer = setTimeout(() => {
            this.wsReconnectTimer = null;
            if (!this.destroyed) {
              this.startHttpsPolling(true);
            }
          }, delay);
          return;
        }

        this.isCurrentlyReconnecting = false;
        this.events.onError?.(
          data.code || 'JOIN_FAILED',
          data.message || 'Tahta ile bağlantı kurulamadı. Kodu kontrol ediniz.'
        );
        return;
      }

      this.setMode('meb-https');
      this.isPolling = true;
      this.httpPollErrorCount = 0;

      if (!this.hasEmittedReady) {
        this.hasEmittedReady = true;
        this.events.onReady?.('meb-https');
      } else {
        this.markRecovered('meb-https');
      }

      if (this.role === 'tahta' && data.remoteOnline && !this.peerCurrentlyConnected) {
        this.peerCurrentlyConnected = true;
        this.events.onPeerConnected?.('meb-https');
      }

      this.pollLoop();
      this.scheduleWebSocketUpgradeAttempt(25000);
    } catch {
      if (isReconnect && this.hasEmittedReady) {
        this.markReconnecting('meb-https');
        const delay = computeBackoffMs(this.reconnectAttempt, 1000, 8000);
        this.wsReconnectTimer = setTimeout(() => {
          this.wsReconnectTimer = null;
          if (!this.destroyed) {
            this.startHttpsPolling(true);
          }
        }, delay);
        return;
      }
      this.events.onError?.(
        'NETWORK_ERROR',
        'Sunucu ile HTTPS bağlantısı kurulamadı. İnternet erişiminizi kontrol edin.'
      );
    }
  }

  private async pollLoop(): Promise<void> {
    let consecutiveClosedResponses = 0;

    while (!this.destroyed && this.isPolling) {
      const controller = new AbortController();
      this.pollAbort = controller;

      try {
        const res = await fetch(
          `/api/room/${encodeURIComponent(this.pin)}/poll?role=${this.role}&clientId=${encodeURIComponent(this.clientId)}`,
          {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal,
          }
        );

        if (this.destroyed || !this.isPolling) break;

        if (!res.ok) {
          this.httpPollErrorCount += 1;
          if (this.httpPollErrorCount >= 2) {
            this.markReconnecting('meb-https');
          }
          await new Promise((r) => setTimeout(r, computeBackoffMs(this.httpPollErrorCount, 800, 6000)));
          continue;
        }

        if (this.httpPollErrorCount > 0 || this.isCurrentlyReconnecting) {
          this.httpPollErrorCount = 0;
          this.markRecovered('meb-https');
        }

        const data = (await res.json()) as {
          ok?: boolean;
          code?: string;
          messages?: Array<Record<string, unknown>>;
          boardOnline?: boolean;
        };

        if (!data.ok && data.code === 'ROOM_CLOSED') {
          if (this.role === 'kumanda') {
            consecutiveClosedResponses += 1;
            if (consecutiveClosedResponses < 3) {
              this.markReconnecting('meb-https');
              await new Promise((r) => setTimeout(r, 1500));
              await fetch(`/api/room/${encodeURIComponent(this.pin)}/join`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ role: 'kumanda', clientId: this.clientId }),
              }).catch(() => {});
              continue;
            }
            this.isCurrentlyReconnecting = false;
            this.events.onPeerDisconnected?.();
            break;
          }
          // Re-register board automatically if server restarted
          await fetch(`/api/room/${encodeURIComponent(this.pin)}/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ role: 'tahta', clientId: this.clientId }),
          }).catch(() => {});
          continue;
        }

        consecutiveClosedResponses = 0;

        if (Array.isArray(data.messages)) {
          for (const raw of data.messages) {
            const msgType = String(raw.type || '');
            if (msgType === '__REMOTE_CONNECTED__') {
              if (!this.peerCurrentlyConnected) {
                this.peerCurrentlyConnected = true;
                this.events.onPeerConnected?.('meb-https');
              }
            } else if (msgType === '__REMOTE_DISCONNECTED__' || msgType === '__BOARD_DISCONNECTED__') {
              this.peerCurrentlyConnected = false;
              this.isCurrentlyReconnecting = false;
              this.events.onPeerDisconnected?.();
            } else {
              this.events.onMessage(raw as unknown as PeerMessage);
            }
          }
        }
      } catch (err) {
        if (this.destroyed || !this.isPolling) break;
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        if (isAbort) {
          // Deliberately aborted during network handoff -> immediately re-poll on new interface
          continue;
        }
        this.httpPollErrorCount += 1;
        if (this.httpPollErrorCount >= 2) {
          this.markReconnecting('meb-https');
        }
        await new Promise((r) => setTimeout(r, computeBackoffMs(this.httpPollErrorCount, 800, 7000)));
      }
    }
  }

  // ==================== OPTIMIZED WEBRTC (STUN/TURN + ICE RESTART + AUTO-RECONNECT) ====================

  private getPeerConnection(conn: DataConnection | null): RTCPeerConnection | null {
    if (!conn) return null;
    const pc = (conn as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;
    return pc || null;
  }

  private clearPeerTimers() {
    if (this.peerReconnectTimer) {
      clearTimeout(this.peerReconnectTimer);
      this.peerReconnectTimer = null;
    }
    if (this.peerSignalingReconnectTimer) {
      clearTimeout(this.peerSignalingReconnectTimer);
      this.peerSignalingReconnectTimer = null;
    }
    if (this.peerKeepaliveTimer) {
      clearInterval(this.peerKeepaliveTimer);
      this.peerKeepaliveTimer = null;
    }
    if (this.peerIceRestartTimer) {
      clearTimeout(this.peerIceRestartTimer);
      this.peerIceRestartTimer = null;
    }
  }

  private sendPeerKeepalivePing() {
    if (!this.peerConn || !this.peerConn.open) return;
    try {
      const packet: InternalKeepalivePacket = { __keepalive: 'ping', ts: Date.now() };
      this.peerConn.send(packet);
    } catch {
      // Handled by watchdog / close
    }
  }

  private startPeerKeepalive(conn: DataConnection) {
    if (this.peerKeepaliveTimer) {
      clearInterval(this.peerKeepaliveTimer);
    }
    this.peerLastPongAt = Date.now();

    this.peerKeepaliveTimer = setInterval(() => {
      if (this.destroyed || this.peerConn !== conn) {
        if (this.peerKeepaliveTimer) {
          clearInterval(this.peerKeepaliveTimer);
          this.peerKeepaliveTimer = null;
        }
        return;
      }

      if (!conn.open) return;

      // Silent mobile NAT drop detection (half-open WebRTC DataChannel)
      if (Date.now() - this.peerLastPongAt > PEER_KEEPALIVE_TIMEOUT_MS) {
        this.triggerIceRestartOrReconnect(conn);
        return;
      }

      this.sendPeerKeepalivePing();
    }, PEER_KEEPALIVE_INTERVAL_MS);
  }

  private triggerIceRestartOrReconnect(conn: DataConnection) {
    if (this.destroyed || this.peerConn !== conn) return;
    const pc = this.getPeerConnection(conn);

    if (pc && typeof pc.restartIce === 'function' && pc.signalingState !== 'closed') {
      try {
        this.markReconnecting('peerjs-p2p');
        pc.restartIce();
      } catch {
        // Fall through to full DataConnection reopen
      }
    }

    if (this.peerIceRestartTimer) {
      clearTimeout(this.peerIceRestartTimer);
    }
    this.peerIceRestartTimer = setTimeout(() => {
      this.peerIceRestartTimer = null;
      if (this.destroyed || this.peerConn !== conn) return;
      const currentPc = this.getPeerConnection(conn);
      const healthy =
        conn.open &&
        (!currentPc ||
          currentPc.iceConnectionState === 'connected' ||
          currentPc.iceConnectionState === 'completed');
      if (!healthy) {
        this.peerIceFailureCount += 1;
        // After 2 failed direct/STUN attempts on strict 4G/5G Symmetric NAT, switch to TURN relay-only
        if (this.peerIceFailureCount >= 2 && !this.forceTurnRelayOnly) {
          this.forceTurnRelayOnly = true;
          this.schedulePeerFullReconnect();
          return;
        }
        if (this.role === 'kumanda') {
          this.schedulePeerDataReconnect();
        }
      }
    }, 3500);
  }

  private attachPeerConnectionObservers(conn: DataConnection) {
    const attach = () => {
      const pc = this.getPeerConnection(conn);
      if (!pc) return;

      const onIceStateChange = () => {
        if (this.destroyed || this.peerConn !== conn) return;
        const state = pc.iceConnectionState;

        if (state === 'connected' || state === 'completed') {
          this.peerLastPongAt = Date.now();
          if (this.peerIceRestartTimer) {
            clearTimeout(this.peerIceRestartTimer);
            this.peerIceRestartTimer = null;
          }
          if (this.isCurrentlyReconnecting) {
            this.markRecovered('peerjs-p2p');
          }
        } else if (state === 'disconnected') {
          // Wait briefly for 4G packet jitter to clear, then call ICE restart
          if (this.peerIceRestartTimer) clearTimeout(this.peerIceRestartTimer);
          this.peerIceRestartTimer = setTimeout(() => {
            if (!this.destroyed && this.peerConn === conn && pc.iceConnectionState === 'disconnected') {
              this.triggerIceRestartOrReconnect(conn);
            }
          }, 2200);
        } else if (state === 'failed') {
          this.peerIceFailureCount += 1;
          if (this.peerIceFailureCount >= 2 && !this.forceTurnRelayOnly) {
            this.forceTurnRelayOnly = true;
            this.schedulePeerFullReconnect();
          } else {
            this.triggerIceRestartOrReconnect(conn);
          }
        }
      };

      pc.addEventListener('iceconnectionstatechange', onIceStateChange);
      pc.addEventListener('connectionstatechange', () => {
        if (this.destroyed || this.peerConn !== conn) return;
        if (pc.connectionState === 'failed') {
          this.triggerIceRestartOrReconnect(conn);
        } else if (pc.connectionState === 'connected') {
          this.peerLastPongAt = Date.now();
          if (this.isCurrentlyReconnecting) {
            this.markRecovered('peerjs-p2p');
          }
        }
      });
    };

    // PeerJS creates RTCPeerConnection asynchronously on open/connect
    if (this.getPeerConnection(conn)) {
      attach();
    } else {
      setTimeout(attach, 150);
    }
  }

  private bindPeerDataConnection(conn: DataConnection) {
    this.peerConn = conn;
    this.attachPeerConnectionObservers(conn);

    conn.on('open', () => {
      if (this.destroyed || this.peerConn !== conn) return;
      this.peerLastPongAt = Date.now();
      this.startPeerKeepalive(conn);

      if (this.role === 'tahta') {
        if (!this.peerCurrentlyConnected) {
          this.peerCurrentlyConnected = true;
          this.events.onPeerConnected?.('peerjs-p2p');
        } else {
          this.markRecovered('peerjs-p2p');
        }
      } else {
        if (!this.hasEmittedReady) {
          this.hasEmittedReady = true;
          this.events.onReady?.('peerjs-p2p');
        } else {
          this.markRecovered('peerjs-p2p');
        }
      }
    });

    conn.on('data', (raw: unknown) => {
      if (this.destroyed) return;
      this.peerLastPongAt = Date.now();

      if (isInternalKeepalive(raw)) {
        if (raw.__keepalive === 'ping' && conn.open) {
          try {
            const pong: InternalKeepalivePacket = { __keepalive: 'pong', ts: raw.ts };
            conn.send(pong);
          } catch {
            // safe
          }
        }
        return;
      }

      this.events.onMessage(raw as PeerMessage);
    });

    conn.on('close', () => {
      if (this.destroyed || this.peerConn !== conn) return;
      if (this.peerKeepaliveTimer) {
        clearInterval(this.peerKeepaliveTimer);
        this.peerKeepaliveTimer = null;
      }
      this.peerConn = null;

      if (this.role === 'kumanda' && this.hasEmittedReady) {
        this.schedulePeerDataReconnect();
      } else if (this.role === 'tahta') {
        this.peerCurrentlyConnected = false;
        this.events.onPeerDisconnected?.();
      }
    });

    conn.on('error', () => {
      if (this.destroyed || this.peerConn !== conn) return;
      if (this.role === 'kumanda' && this.hasEmittedReady) {
        this.schedulePeerDataReconnect();
      } else if (this.role === 'kumanda' && !this.hasEmittedReady) {
        // First connect failed (often due to Symmetric NAT blocking STUN) -> retry with TURN relay-only
        if (!this.forceTurnRelayOnly) {
          this.forceTurnRelayOnly = true;
          this.schedulePeerFullReconnect();
        } else {
          this.events.onError?.('PEER_CONN_ERROR', 'Tahta ile bağlantı kurulamadı.');
        }
      }
    });
  }

  private schedulePeerDataReconnect() {
    if (this.destroyed || this.role !== 'kumanda' || this.peerReconnectTimer) return;

    if (this.reconnectAttempt >= MAX_PEER_RECONNECT_ATTEMPTS) {
      this.isCurrentlyReconnecting = false;
      this.events.onPeerDisconnected?.();
      return;
    }

    this.markReconnecting('peerjs-p2p');
    const delay = computeBackoffMs(this.reconnectAttempt, 900, 8000);

    this.peerReconnectTimer = setTimeout(() => {
      this.peerReconnectTimer = null;
      if (this.destroyed) return;

      if (!this.peer || this.peer.destroyed) {
        this.connectPeerJsFallback(true);
        return;
      }

      if (this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          this.connectPeerJsFallback(true);
          return;
        }
      }

      try {
        if (this.peerConn) {
          try {
            this.peerConn.close();
          } catch {
            // safe
          }
          this.peerConn = null;
        }
        const conn = this.peer.connect(`tahta-${this.pin}`, { reliable: true });
        this.bindPeerDataConnection(conn);
      } catch {
        this.schedulePeerDataReconnect();
      }
    }, delay);
  }

  private schedulePeerFullReconnect() {
    if (this.destroyed || this.peerReconnectTimer) return;

    if (this.reconnectAttempt >= MAX_PEER_RECONNECT_ATTEMPTS) {
      this.isCurrentlyReconnecting = false;
      if (this.hasEmittedReady) {
        this.events.onPeerDisconnected?.();
      } else {
        this.events.onError?.('PEER_CONN_ERROR', 'Tahta ile WebRTC bağlantısı kurulamadı.');
      }
      return;
    }

    this.markReconnecting('peerjs-p2p');
    const delay = computeBackoffMs(this.reconnectAttempt, 1000, 9000);

    this.peerReconnectTimer = setTimeout(() => {
      this.peerReconnectTimer = null;
      if (!this.destroyed) {
        this.connectPeerJsFallback(true);
      }
    }, delay);
  }

  private async connectPeerJsFallback(isReconnect = false): Promise<void> {
    if (this.destroyed) return;
    try {
      this.clearPeerTimers();
      if (this.peerConn) {
        try {
          this.peerConn.close();
        } catch {
          // safe
        }
        this.peerConn = null;
      }
      if (this.peer) {
        try {
          this.peer.destroy();
        } catch {
          // safe
        }
        this.peer = null;
      }

      const [{ default: PeerClass }, rtcConfig] = await Promise.all([
        import('peerjs'),
        this.fetchOptimizedIceConfig(this.forceTurnRelayOnly),
      ]);
      if (this.destroyed) return;

      const peerId =
        this.role === 'tahta'
          ? `tahta-${this.pin}`
          : `kumanda-${this.pin}-${Math.random().toString(36).slice(2, 7)}`;

      const peer = new PeerClass(peerId, {
        debug: 1,
        pingInterval: 10000,
        config: rtcConfig,
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.destroyed || this.peer !== peer) return;
        this.setMode('peerjs-p2p');

        if (this.role === 'tahta') {
          if (!this.hasEmittedReady) {
            this.hasEmittedReady = true;
            this.events.onReady?.('peerjs-p2p');
          } else {
            this.markRecovered('peerjs-p2p');
          }
        } else {
          const conn = peer.connect(`tahta-${this.pin}`, { reliable: true });
          this.bindPeerDataConnection(conn);
        }
      });

      if (this.role === 'tahta') {
        peer.on('connection', (conn) => {
          if (this.destroyed) return;
          if (this.peerConn && this.peerConn !== conn) {
            try {
              this.peerConn.close();
            } catch {
              // safe
            }
          }
          this.bindPeerDataConnection(conn);
        });
      }

      // Auto-recover PeerJS signaling WebSocket after mobile tower / Wi-Fi handoff
      peer.on('disconnected', () => {
        if (this.destroyed || this.peer !== peer || peer.destroyed) return;
        if (this.peerSignalingReconnectTimer) return;

        this.markReconnecting('peerjs-p2p');
        const delay = computeBackoffMs(this.reconnectAttempt, 900, 8000);
        this.peerSignalingReconnectTimer = setTimeout(() => {
          this.peerSignalingReconnectTimer = null;
          if (!this.destroyed && this.peer === peer && !peer.destroyed && peer.disconnected) {
            try {
              peer.reconnect();
            } catch {
              this.schedulePeerFullReconnect();
            }
          }
        }, delay);
      });

      peer.on('error', (err) => {
        if (this.destroyed || this.peer !== peer) return;
        const errType = err.type || 'PEER_ERROR';

        if (errType === 'peer-unavailable') {
          if (isReconnect && this.hasEmittedReady && this.reconnectAttempt < 5) {
            this.schedulePeerDataReconnect();
            return;
          }
          this.isCurrentlyReconnecting = false;
          this.events.onError?.(
            'BOARD_NOT_FOUND',
            'Tahta bulunamadı. Tahtadaki 6 haneli kodun aktif olduğundan emin olun.'
          );
          return;
        }

        // Transient mobile signaling/network errors -> auto-recover instead of dropping session
        if (
          errType === 'network' ||
          errType === 'disconnected' ||
          errType === 'server-error' ||
          errType === 'socket-error' ||
          errType === 'socket-closed' ||
          errType === 'webrtc'
        ) {
          if (errType === 'webrtc') {
            this.peerIceFailureCount += 1;
            if (this.peerIceFailureCount >= 2) {
              this.forceTurnRelayOnly = true;
            }
          }
          if (this.hasEmittedReady || this.reconnectAttempt < 3) {
            this.schedulePeerFullReconnect();
            return;
          }
        }

        this.isCurrentlyReconnecting = false;
        this.events.onError?.(errType, `Bağlantı hatası: ${err.message || errType}`);
      });
    } catch {
      if (isReconnect && this.hasEmittedReady) {
        this.schedulePeerFullReconnect();
      } else {
        this.events.onError?.('INIT_ERROR', 'Bağlantı motoru başlatılamadı.');
      }
    }
  }

  // ==================== OUTBOUND SEND & RETRYABLE DRAIN ====================

  public send(msg: PeerMessage): void {
    if (this.destroyed) return;

    if (this.mode === 'meb-ws' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg));
        return;
      } catch {
        // fall through to buffer / HTTP queue
      }
    }

    if (this.mode === 'meb-https' || (this.mode === 'meb-ws' && (!this.ws || this.ws.readyState !== WebSocket.OPEN))) {
      // Replace older droppable messages in local queue
      if (DROPPABLE_TYPES.has(msg.type) && this.httpSendQueue.length > 0) {
        for (let i = this.httpSendQueue.length - 1; i >= 0; i--) {
          if (this.httpSendQueue[i].type === msg.type) {
            this.httpSendQueue.splice(i, 1);
          }
        }
      }
      if (this.mode === 'meb-ws' && !this.isPolling) {
        this.enqueuePendingOutbound(msg);
      } else {
        this.httpSendQueue.push(msg);
        this.scheduleHttpFlush();
      }
      return;
    }

    if (this.mode === 'peerjs-p2p') {
      if (this.peerConn && this.peerConn.open) {
        try {
          this.peerConn.send(msg);
          return;
        } catch {
          // Buffer below
        }
      }
      this.enqueuePendingOutbound(msg);
    }
  }

  public async waitForDrain(): Promise<void> {
    if (this.destroyed) return;

    if (this.mode === 'meb-ws' && this.ws) {
      while (!this.destroyed && this.ws && this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount > 128 * 1024) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return;
    }

    if (this.mode === 'meb-https') {
      if (this.httpSendQueue.length >= 4 || this.isFlushingHttp) {
        await new Promise<void>((resolve) => {
          this.httpFlushWaiters.push(resolve);
          this.flushHttpQueue();
        });
      }
      return;
    }

    if (this.mode === 'peerjs-p2p' && this.peerConn) {
      const dc = (this.peerConn as unknown as { dataChannel?: RTCDataChannel })?.dataChannel;
      while (!this.destroyed && dc && dc.bufferedAmount > 128 * 1024) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  }

  private scheduleHttpFlush(delayMs = 20) {
    if (this.httpFlushTimer || this.isFlushingHttp) return;
    this.httpFlushTimer = setTimeout(() => {
      this.httpFlushTimer = null;
      this.flushHttpQueue();
    }, delayMs);
  }

  private async flushHttpQueue() {
    if (this.isFlushingHttp || this.destroyed || this.httpSendQueue.length === 0) {
      return;
    }
    this.isFlushingHttp = true;

    try {
      while (!this.destroyed && this.httpSendQueue.length > 0) {
        const batch: PeerMessage[] = [];
        let approxBytes = 0;
        while (this.httpSendQueue.length > 0 && batch.length < 25) {
          const next = this.httpSendQueue[0];
          const est =
            next.type === 'MEDIA_CHUNK'
              ? next.data.length
              : next.type === 'CAMERA_FRAME'
                ? next.dataUrl.length
                : 256;
          if (batch.length > 0 && approxBytes + est > 1_800_000) break;
          batch.push(this.httpSendQueue.shift()!);
          approxBytes += est;
        }

        try {
          const res = await fetch(`/api/room/${encodeURIComponent(this.pin)}/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              role: this.role,
              clientId: this.clientId,
              messages: batch,
            }),
          });

          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          this.httpSendRetryCount = 0;
        } catch {
          // Re-queue non-droppable messages so commands/chunks survive transient 4G dropouts
          const retryable = batch.filter((m) => !DROPPABLE_TYPES.has(m.type));
          if (retryable.length > 0 && this.httpSendRetryCount < 4) {
            this.httpSendRetryCount += 1;
            this.httpSendQueue.unshift(...retryable);
            const backoff = computeBackoffMs(this.httpSendRetryCount, 600, 4000);
            this.scheduleHttpFlush(backoff);
          }
          break;
        }
      }
    } finally {
      this.isFlushingHttp = false;
      const waiters = this.httpFlushWaiters.splice(0, this.httpFlushWaiters.length);
      waiters.forEach((w) => w());
    }
  }

  private cleanupWebSocket(cleanClose = false) {
    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    this.clearWsReconnectTimer();
    this.clearWsUpgradeTimer();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        if (cleanClose) {
          this.ws.close(1000, 'Client disconnect');
        } else {
          this.ws.close();
        }
      } catch {
        // safe
      }
      this.ws = null;
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.isPolling = false;
    this.isCurrentlyReconnecting = false;

    this.unbindMobileLifecycleEvents();
    this.cleanupWebSocket(true);
    this.clearPeerTimers();

    if (this.httpFlushTimer) {
      clearTimeout(this.httpFlushTimer);
      this.httpFlushTimer = null;
    }
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }

    if (this.mode === 'meb-https' && typeof window !== 'undefined') {
      const payload = JSON.stringify({ role: this.role, clientId: this.clientId });
      try {
        if (navigator.sendBeacon) {
          navigator.sendBeacon(
            `/api/room/${encodeURIComponent(this.pin)}/leave`,
            new Blob([payload], { type: 'application/json' })
          );
        } else {
          fetch(`/api/room/${encodeURIComponent(this.pin)}/leave`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      } catch {
        // safe
      }
    }

    if (this.peerConn) {
      try {
        this.peerConn.close();
      } catch {
        // safe
      }
      this.peerConn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // safe
      }
      this.peer = null;
    }
  }
}
