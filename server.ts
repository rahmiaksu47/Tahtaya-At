import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const distDir = path.resolve(__dirname, 'dist');
const isProd =
  process.env.NODE_ENV === 'production' ||
  process.env.npm_lifecycle_event === 'start';

const PIN_REGEX = /^\d{6}$/;

interface RelayEnvelope {
  seq: number;
  payload: Record<string, unknown>;
}

interface PollClient {
  id: string;
  role: 'tahta' | 'kumanda';
  lastSeen: number;
  queue: RelayEnvelope[];
  waiters: Set<() => void>;
}

interface RoomState {
  pin: string;
  tahtaWs: WebSocket | null;
  kumandaWs: Map<string, WebSocket>;
  tahtaPoll: Map<string, PollClient>;
  kumandaPoll: Map<string, PollClient>;
  tahtaGraceTimer: ReturnType<typeof setTimeout> | null;
  kumandaGraceTimer: ReturnType<typeof setTimeout> | null;
  seq: number;
  lastActivity: number;
}

const MOBILE_HANDOFF_GRACE_MS = 12000;

const DEFAULT_ICE_SERVERS: Array<{
  urls: string | string[];
  username?: string;
  credential?: string;
}> = [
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
  // Mobile CGNAT / Symmetric NAT TURN relays over UDP, TCP 80, TCP 443 & TLS 443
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

function buildIceServersConfig() {
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    } catch {
      // Fallback to env TURN_URLS or defaults
    }
  }

  const customTurnUrls = (process.env.TURN_URLS || '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  if (customTurnUrls.length > 0) {
    const customEntry: {
      urls: string[];
      username?: string;
      credential?: string;
    } = { urls: customTurnUrls };
    if (process.env.TURN_USERNAME) customEntry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) customEntry.credential = process.env.TURN_CREDENTIAL;
    return [DEFAULT_ICE_SERVERS[0], customEntry];
  }

  return DEFAULT_ICE_SERVERS;
}

const rooms = new Map<string, RoomState>();

const DROPPABLE_TYPES = new Set([
  'CAMERA_FRAME',
  'LASER_MOVE',
  'MOUSE_MOVE',
]);

function getOrCreateRoom(pin: string): RoomState {
  let room = rooms.get(pin);
  if (!room) {
    room = {
      pin,
      tahtaWs: null,
      kumandaWs: new Map(),
      tahtaPoll: new Map(),
      kumandaPoll: new Map(),
      tahtaGraceTimer: null,
      kumandaGraceTimer: null,
      seq: 0,
      lastActivity: Date.now(),
    };
    rooms.set(pin, room);
  }
  room.lastActivity = Date.now();
  return room;
}

function clearBoardGraceTimer(room: RoomState) {
  if (room.tahtaGraceTimer) {
    clearTimeout(room.tahtaGraceTimer);
    room.tahtaGraceTimer = null;
  }
}

function clearRemoteGraceTimer(room: RoomState) {
  if (room.kumandaGraceTimer) {
    clearTimeout(room.kumandaGraceTimer);
    room.kumandaGraceTimer = null;
  }
}

function isBoardOnline(room: RoomState | undefined, includeGraceWindow = true): boolean {
  if (!room) return false;
  if (room.tahtaWs && room.tahtaWs.readyState === WebSocket.OPEN) {
    return true;
  }
  if (includeGraceWindow && room.tahtaGraceTimer !== null) {
    return true;
  }
  const now = Date.now();
  for (const client of room.tahtaPoll.values()) {
    if (now - client.lastSeen < 35000) {
      return true;
    }
  }
  return false;
}

function enqueueForPollClient(client: PollClient, seq: number, payload: Record<string, unknown>) {
  const msgType = typeof payload.type === 'string' ? payload.type : '';

  // Keep only the latest frame/cursor update to prevent lag buildup
  if (DROPPABLE_TYPES.has(msgType) && client.queue.length > 0) {
    for (let i = client.queue.length - 1; i >= 0; i--) {
      if (client.queue[i].payload.type === msgType) {
        client.queue.splice(i, 1);
      }
    }
  }

  // Hard cap to avoid unbounded memory usage if a client vanishes
  if (client.queue.length >= 2500) {
    const dropIdx = client.queue.findIndex((item) =>
      DROPPABLE_TYPES.has(String(item.payload.type || ''))
    );
    if (dropIdx >= 0) {
      client.queue.splice(dropIdx, 1);
    } else {
      client.queue.shift();
    }
  }

  client.queue.push({ seq, payload });

  if (client.waiters.size > 0) {
    for (const wake of client.waiters) {
      wake();
    }
    client.waiters.clear();
  }
}

function deliverToRole(
  room: RoomState,
  targetRole: 'tahta' | 'kumanda',
  payload: Record<string, unknown>
) {
  room.lastActivity = Date.now();
  const seq = ++room.seq;
  const serialized = JSON.stringify(payload);

  if (targetRole === 'tahta') {
    if (room.tahtaWs && room.tahtaWs.readyState === WebSocket.OPEN) {
      try {
        room.tahtaWs.send(serialized);
      } catch {
        // Ignore broken socket
      }
    }
    for (const client of room.tahtaPoll.values()) {
      enqueueForPollClient(client, seq, payload);
    }
  } else {
    for (const ws of room.kumandaWs.values()) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(serialized);
        } catch {
          // Ignore broken socket
        }
      }
    }
    for (const client of room.kumandaPoll.values()) {
      enqueueForPollClient(client, seq, payload);
    }
  }
}

function hasAnyRemote(room: RoomState): boolean {
  for (const ws of room.kumandaWs.values()) {
    if (ws.readyState === WebSocket.OPEN) return true;
  }
  const now = Date.now();
  for (const client of room.kumandaPoll.values()) {
    if (now - client.lastSeen < 35000) return true;
  }
  return false;
}

// Periodic cleanup of stale poll clients and idle rooms
setInterval(() => {
  const now = Date.now();
  for (const [pin, room] of rooms.entries()) {
    for (const [id, client] of room.tahtaPoll.entries()) {
      if (now - client.lastSeen > 45000) {
        room.tahtaPoll.delete(id);
        if (!isBoardOnline(room)) {
          deliverToRole(room, 'kumanda', { type: '__BOARD_DISCONNECTED__' });
        }
      }
    }
    for (const [id, client] of room.kumandaPoll.entries()) {
      if (now - client.lastSeen > 45000) {
        room.kumandaPoll.delete(id);
        if (!hasAnyRemote(room)) {
          deliverToRole(room, 'tahta', { type: '__REMOTE_DISCONNECTED__', clientId: id });
        }
      }
    }
    const empty =
      (!room.tahtaWs || room.tahtaWs.readyState !== WebSocket.OPEN) &&
      room.kumandaWs.size === 0 &&
      room.tahtaPoll.size === 0 &&
      room.kumandaPoll.size === 0;
    if (empty && now - room.lastActivity > 5 * 60 * 1000) {
      rooms.delete(pin);
    }
  }
}, 15000);

async function startServer() {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '8mb' }));

  // Health probe for clients to detect MEB-safe same-origin HTTPS/WSS Relay
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, relay: 'meb-https-ws', timestamp: Date.now() });
  });

  // Optimized WebRTC STUN/TURN ICE server configuration for mobile CGNAT / Symmetric NAT traversal
  app.get('/api/ice-servers', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      iceServers: buildIceServersConfig(),
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
  });

  // Pure-HTTPS Relay: Join / Register room (works even when MEB proxy blocks WebSocket upgrades)
  app.post('/api/room/:pin/join', (req, res) => {
    const pin = String(req.params.pin || '').trim();
    const role = req.body?.role === 'tahta' ? 'tahta' : req.body?.role === 'kumanda' ? 'kumanda' : null;
    const clientId = String(req.body?.clientId || '').trim().slice(0, 64);

    if (!PIN_REGEX.test(pin) || !role || !clientId) {
      res.status(400).json({ ok: false, code: 'INVALID_PARAMS', message: 'Geçersiz oda kodu veya istemci bilgisi.' });
      return;
    }

    if (role === 'kumanda') {
      const existing = rooms.get(pin);
      if (!isBoardOnline(existing)) {
        res.status(404).json({
          ok: false,
          code: 'BOARD_NOT_FOUND',
          message: 'Tahta bulunamadı. Tahtadaki 6 haneli kodun aktif olduğundan emin olun.',
        });
        return;
      }
      const room = existing!;
      const wasInGrace = room.kumandaGraceTimer !== null;
      clearRemoteGraceTimer(room);
      const client: PollClient = {
        id: clientId,
        role: 'kumanda',
        lastSeen: Date.now(),
        queue: [],
        waiters: new Set(),
      };
      room.kumandaPoll.set(clientId, client);
      if (!wasInGrace) {
        deliverToRole(room, 'tahta', { type: '__REMOTE_CONNECTED__', clientId });
      }
      res.json({ ok: true, role: 'kumanda', boardOnline: true });
      return;
    }

    // role === 'tahta'
    const room = getOrCreateRoom(pin);
    clearBoardGraceTimer(room);
    const client: PollClient = {
      id: clientId,
      role: 'tahta',
      lastSeen: Date.now(),
      queue: [],
      waiters: new Set(),
    };
    room.tahtaPoll.set(clientId, client);
    res.json({ ok: true, role: 'tahta', remoteOnline: hasAnyRemote(room) });
  });

  // Pure-HTTPS Relay: Send one or batched messages to the peer in the room
  app.post('/api/room/:pin/send', (req, res) => {
    const pin = String(req.params.pin || '').trim();
    const role = req.body?.role === 'tahta' ? 'tahta' : req.body?.role === 'kumanda' ? 'kumanda' : null;
    const clientId = String(req.body?.clientId || '').trim().slice(0, 64);

    if (!PIN_REGEX.test(pin) || !role || !clientId) {
      res.status(400).json({ ok: false, message: 'Geçersiz istek.' });
      return;
    }

    const room = rooms.get(pin);
    if (!room) {
      res.status(404).json({ ok: false, code: 'ROOM_CLOSED', message: 'Oda bulunamadı.' });
      return;
    }

    // Touch sender poll client if registered
    const senderPool = role === 'tahta' ? room.tahtaPoll : room.kumandaPoll;
    const sender = senderPool.get(clientId);
    if (sender) {
      sender.lastSeen = Date.now();
    }

    const targetRole = role === 'tahta' ? 'kumanda' : 'tahta';
    const messages: unknown[] = Array.isArray(req.body?.messages)
      ? req.body.messages
      : req.body?.payload
        ? [req.body.payload]
        : [];

    for (const item of messages) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        deliverToRole(room, targetRole, item as Record<string, unknown>);
      }
    }

    res.json({ ok: true, delivered: messages.length });
  });

  // Pure-HTTPS Relay: Long-polling receive endpoint (returns immediately on new messages, max 15s wait)
  app.get('/api/room/:pin/poll', (req, res) => {
    const pin = String(req.params.pin || '').trim();
    const role = req.query.role === 'tahta' ? 'tahta' : req.query.role === 'kumanda' ? 'kumanda' : null;
    const clientId = String(req.query.clientId || '').trim().slice(0, 64);

    res.setHeader('Cache-Control', 'no-store');

    if (!PIN_REGEX.test(pin) || !role || !clientId) {
      res.status(400).json({ ok: false, messages: [] });
      return;
    }

    let room = rooms.get(pin);
    if (!room && role === 'tahta') {
      room = getOrCreateRoom(pin);
    }
    if (!room) {
      res.json({ ok: false, code: 'ROOM_CLOSED', messages: [], boardOnline: false });
      return;
    }

    const pool = role === 'tahta' ? room.tahtaPoll : room.kumandaPoll;
    let client = pool.get(clientId);
    if (!client) {
      client = {
        id: clientId,
        role,
        lastSeen: Date.now(),
        queue: [],
        waiters: new Set(),
      };
      pool.set(clientId, client);
    }
    client.lastSeen = Date.now();

    const flush = () => {
      const drained = client!.queue.splice(0, client!.queue.length).map((e) => e.payload);
      res.json({
        ok: true,
        messages: drained,
        boardOnline: isBoardOnline(room),
      });
    };

    if (client.queue.length > 0) {
      flush();
      return;
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      client!.waiters.delete(finish);
      if (!res.headersSent) {
        flush();
      }
    };

    const timer = setTimeout(finish, 15000);
    client.waiters.add(finish);

    req.on('close', () => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        client!.waiters.delete(finish);
      }
    });
  });

  // Pure-HTTPS Relay: Explicit Leave
  app.post('/api/room/:pin/leave', (req, res) => {
    const pin = String(req.params.pin || '').trim();
    const role = req.body?.role === 'tahta' ? 'tahta' : req.body?.role === 'kumanda' ? 'kumanda' : null;
    const clientId = String(req.body?.clientId || '').trim().slice(0, 64);

    const room = rooms.get(pin);
    if (room && role && clientId) {
      if (role === 'tahta') {
        room.tahtaPoll.delete(clientId);
        if (!isBoardOnline(room)) {
          deliverToRole(room, 'kumanda', { type: '__BOARD_DISCONNECTED__' });
        }
      } else {
        room.kumandaPoll.delete(clientId);
        if (!hasAnyRemote(room)) {
          deliverToRole(room, 'tahta', { type: '__REMOTE_DISCONNECTED__', clientId });
        }
      }
    }
    res.json({ ok: true });
  });

  // Create HTTP server & attach WebSocket Relay on /ws/room (same port 3000 / HTTPS 443)
  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
  });

  server.on('upgrade', (request, socket, head) => {
    const urlStr = request.url || '/';
    if (!urlStr.startsWith('/ws/room')) {
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws, request) => {
    const reqUrl = new URL(request.url || '/ws/room', `http://${request.headers.host || 'localhost'}`);
    const pin = (reqUrl.searchParams.get('pin') || '').trim();
    const role = reqUrl.searchParams.get('role') === 'tahta'
      ? 'tahta'
      : reqUrl.searchParams.get('role') === 'kumanda'
        ? 'kumanda'
        : null;
    const clientId = (reqUrl.searchParams.get('clientId') || `c-${Date.now()}`).trim().slice(0, 64);

    if (!PIN_REGEX.test(pin) || !role) {
      ws.send(JSON.stringify({ type: '__ROOM_ERROR__', code: 'INVALID_PARAMS', message: 'Geçersiz 6 haneli oda kodu.' }));
      ws.close(1008, 'Invalid params');
      return;
    }

    if (role === 'kumanda') {
      const existing = rooms.get(pin);
      if (!isBoardOnline(existing)) {
        ws.send(
          JSON.stringify({
            type: '__ROOM_ERROR__',
            code: 'BOARD_NOT_FOUND',
            message: 'Tahta bulunamadı. Tahtadaki 6 haneli kodun aktif olduğundan emin olun.',
          })
        );
        ws.close(1008, 'Board not found');
        return;
      }

      const room = existing!;
      const wasInGrace = room.kumandaGraceTimer !== null;
      clearRemoteGraceTimer(room);

      const prevWs = room.kumandaWs.get(clientId);
      if (prevWs && prevWs !== ws) {
        try {
          prevWs.close(1000, 'Replaced by reconnect');
        } catch {
          // safe
        }
      }
      room.kumandaWs.set(clientId, ws);
      ws.send(JSON.stringify({ type: '__PEER_READY__', pin }));
      if (!wasInGrace) {
        deliverToRole(room, 'tahta', { type: '__REMOTE_CONNECTED__', clientId });
      }

      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (parsed.type === '__PING__') {
            ws.send(JSON.stringify({ type: '__PONG__', ts: Date.now() }));
            return;
          }
          deliverToRole(room, 'tahta', parsed);
        } catch {
          // Ignore invalid JSON
        }
      });

      ws.on('close', (code) => {
        if (room.kumandaWs.get(clientId) === ws) {
          room.kumandaWs.delete(clientId);
          if (!hasAnyRemote(room)) {
            // Explicit clean leave (code 1000) notifies immediately; abrupt mobile drop gets grace period
            if (code === 1000) {
              clearRemoteGraceTimer(room);
              deliverToRole(room, 'tahta', { type: '__REMOTE_DISCONNECTED__', clientId });
            } else {
              clearRemoteGraceTimer(room);
              room.kumandaGraceTimer = setTimeout(() => {
                room.kumandaGraceTimer = null;
                if (!hasAnyRemote(room)) {
                  deliverToRole(room, 'tahta', { type: '__REMOTE_DISCONNECTED__', clientId });
                }
              }, MOBILE_HANDOFF_GRACE_MS);
            }
          }
        }
      });
    } else {
      // role === 'tahta'
      const room = getOrCreateRoom(pin);
      clearBoardGraceTimer(room);
      if (room.tahtaWs && room.tahtaWs !== ws) {
        try {
          room.tahtaWs.close(1000, 'Replaced by reconnect');
        } catch {
          // safe
        }
      }
      room.tahtaWs = ws;
      ws.send(JSON.stringify({ type: '__ROOM_READY__', pin, remoteOnline: hasAnyRemote(room) }));

      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (parsed.type === '__PING__') {
            ws.send(JSON.stringify({ type: '__PONG__', ts: Date.now() }));
            return;
          }
          deliverToRole(room, 'kumanda', parsed);
        } catch {
          // Ignore invalid JSON
        }
      });

      ws.on('close', (code) => {
        if (room.tahtaWs === ws) {
          room.tahtaWs = null;
          if (!isBoardOnline(room, false)) {
            if (code === 1000) {
              clearBoardGraceTimer(room);
              deliverToRole(room, 'kumanda', { type: '__BOARD_DISCONNECTED__' });
            } else {
              clearBoardGraceTimer(room);
              room.tahtaGraceTimer = setTimeout(() => {
                room.tahtaGraceTimer = null;
                if (!isBoardOnline(room, false)) {
                  deliverToRole(room, 'kumanda', { type: '__BOARD_DISCONNECTED__' });
                }
              }, MOBILE_HANDOFF_GRACE_MS);
            }
          }
        }
      });
    }

    (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    ws.on('pong', () => {
      (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    });

    ws.on('error', () => {
      // Handled by close
    });
  });

  // WebSocket keepalive ping & zombie socket reaper to survive school NAT/mobile carrier timeouts
  const wsPingInterval = setInterval(() => {
    for (const client of wss.clients) {
      const tracked = client as WebSocket & { isAlive?: boolean };
      if (tracked.isAlive === false) {
        try {
          client.terminate();
        } catch {
          // safe
        }
        continue;
      }
      tracked.isAlive = false;
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.ping();
        } catch {
          // safe
        }
      }
    }
  }, 15000);

  wss.on('close', () => {
    clearInterval(wsPingInterval);
  });

  if (isProd && fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Tahtaya At Pro server (MEB HTTPS/WSS Relay) running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
