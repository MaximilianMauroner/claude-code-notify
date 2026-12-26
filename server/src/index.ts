import http from 'node:http';
import fs from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage, ServerResponse } from 'node:http';

const HOST = '127.0.0.1';
const PORT = 3099;
const PID_FILE = '/tmp/claude-notify-server.pid';
const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
// Long enough for the extension's reconnect alarm, short enough to stay relevant.
const UNDELIVERED_TTL_MS = 90 * 1000;
const MAX_UNDELIVERED = 20;

interface Notification {
  type: string;
  title?: string;
  message?: string;
  timestamp?: string;
}

interface HealthResponse {
  status: 'ok';
  connectedClients: number;
  uptime: number;
}

interface NotifyResponse {
  success: boolean;
  clientsNotified: number;
}

interface ErrorResponse {
  error: string;
}

interface PingMessage {
  type: 'ping';
}

interface WelcomeMessage {
  type: 'connected';
  message: string;
  timestamp: string;
}

interface PongMessage {
  type: 'pong';
  timestamp: string;
}

// Store connected WebSocket clients
const clients = new Set<WebSocket>();
// Alerts that arrived while no browser was connected
let undelivered: { message: string; receivedAt: number }[] = [];
let idleShutdownTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

function asNotification(value: unknown): Notification | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as { type?: unknown; title?: unknown; message?: unknown; timestamp?: unknown };
  if (typeof body.type !== 'string') return null;
  const type = body.type.trim();
  if (!type || type === 'connected' || type === 'pong') return null;

  const notification: Notification = { type };
  if (typeof body.title === 'string' && body.title.trim()) notification.title = body.title;
  if (typeof body.message === 'string' && body.message.trim()) notification.message = body.message;
  if (typeof body.timestamp === 'string' && body.timestamp.trim()) notification.timestamp = body.timestamp;
  return notification;
}

// A web page that points its own domain at 127.0.0.1 still sends that domain
// as Host, so only the loopback names are accepted.
function isLocalHost(req: IncomingMessage): boolean {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host ?? '');
}

// Browsers set Origin on every WebSocket and pages cannot change it.
function isExtensionOrigin(origin: string | undefined): boolean {
  return /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin ?? '');
}

// Create HTTP server for receiving notifications from Claude Code hooks
const httpServer = http.createServer(
  (req: IncomingMessage, res: ServerResponse): void => {
    // The hook sends no Origin. Anything that does is a browser page.
    if (!isLocalHost(req) || req.headers.origin !== undefined) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      const errorResponse: ErrorResponse = { error: 'Forbidden' };
      res.end(JSON.stringify(errorResponse));
      return;
    }

    if (req.method === 'POST' && req.url === '/notify') {
      let body = '';

      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });

      req.on('end', () => {
        try {
          const notification = asNotification(JSON.parse(body));
          if (!notification) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            const errorResponse: ErrorResponse = { error: 'Invalid notification type' };
            res.end(JSON.stringify(errorResponse));
            return;
          }

          if (!notification.timestamp) {
            notification.timestamp = new Date().toISOString();
          }

          // Broadcast to all connected WebSocket clients
          const message = JSON.stringify(notification);
          let sentCount = 0;

          clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) {
              client.send(message);
              sentCount++;
            }
          });
          if (sentCount === 0) {
            undelivered = [...undelivered, { message, receivedAt: Date.now() }].slice(-MAX_UNDELIVERED);
            clearIdleShutdown();
            scheduleIdleShutdown();
          }

          console.log(
            `[${new Date().toISOString()}] Notification broadcast: ${notification.type} -> ${sentCount} clients`
          );

          res.writeHead(200, { 'Content-Type': 'application/json' });
          const response: NotifyResponse = { success: true, clientsNotified: sentCount };
          res.end(JSON.stringify(response));
        } catch (error) {
          console.error('Error parsing notification:', error);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          const errorResponse: ErrorResponse = { error: 'Invalid JSON payload' };
          res.end(JSON.stringify(errorResponse));
        }
      });
    } else if (req.method === 'GET' && req.url === '/health') {
      // Health check endpoint
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const response: HealthResponse = {
        status: 'ok',
        connectedClients: clients.size,
        uptime: process.uptime(),
      };
      res.end(JSON.stringify(response));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      const errorResponse: ErrorResponse = { error: 'Not found' };
      res.end(JSON.stringify(errorResponse));
    }
  }
);

// Create WebSocket server attached to HTTP server
const wss = new WebSocketServer({
  server: httpServer,
  verifyClient: ({ req }, done) => done(isLocalHost(req) && isExtensionOrigin(req.headers.origin), 403),
});

function clearIdleShutdown(): void {
  if (idleShutdownTimer) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }
}

function scheduleIdleShutdown(): void {
  if (idleShutdownTimer || isShuttingDown) {
    return;
  }
  idleShutdownTimer = setTimeout(() => {
    idleShutdownTimer = null;
    if (clients.size === 0 && !isShuttingDown) {
      console.log(`[${new Date().toISOString()}] No active clients, shutting down.`);
      shutdown();
    }
  }, IDLE_SHUTDOWN_MS);
}

wss.on('connection', (ws: WebSocket, req: IncomingMessage): void => {
  const clientId = `${req.socket.remoteAddress}:${Date.now()}`;
  clients.add(ws);
  clearIdleShutdown();

  console.log(`[${new Date().toISOString()}] Client connected: ${clientId} (total: ${clients.size})`);

  // Send welcome message
  const welcomeMessage: WelcomeMessage = {
    type: 'connected',
    message: 'Connected to Claude Code notification server',
    timestamp: new Date().toISOString(),
  };
  ws.send(JSON.stringify(welcomeMessage));

  const oldest = Date.now() - UNDELIVERED_TTL_MS;
  for (const { message, receivedAt } of undelivered) {
    if (receivedAt >= oldest) ws.send(message);
  }
  undelivered = [];

  // Handle ping/pong for keepalive
  ws.on('message', (data: Buffer): void => {
    try {
      const message = JSON.parse(data.toString()) as PingMessage;
      if (message.type === 'ping') {
        const pongMessage: PongMessage = { type: 'pong', timestamp: new Date().toISOString() };
        ws.send(JSON.stringify(pongMessage));
      }
    } catch {
      // Ignore invalid messages
    }
  });

  ws.on('close', (): void => {
    clients.delete(ws);
    console.log(`[${new Date().toISOString()}] Client disconnected: ${clientId} (total: ${clients.size})`);
    if (clients.size === 0) {
      scheduleIdleShutdown();
    }
  });

  ws.on('error', (error: Error): void => {
    console.error(`[${new Date().toISOString()}] WebSocket error:`, error);
    clients.delete(ws);
    if (clients.size === 0) {
      scheduleIdleShutdown();
    }
  });
});

// Start server
httpServer.listen(PORT, HOST, (): void => {
  // Write PID file for process management
  fs.writeFileSync(PID_FILE, process.pid.toString());

  console.log(`
╔═══════════════════════════════════════════════════════════════╗
║       Claude Code Notification Server                         ║
╠═══════════════════════════════════════════════════════════════╣
║  HTTP endpoint: http://localhost:${PORT}/notify                 ║
║  WebSocket:     ws://localhost:${PORT}                          ║
║  Health check:  http://localhost:${PORT}/health                 ║
║  PID file:      ${PID_FILE}                       ║
╚═══════════════════════════════════════════════════════════════╝
  `);

  if (clients.size === 0) {
    scheduleIdleShutdown();
  }
});

// Clean up PID file
function cleanupPidFile(): void {
  try {
    if (fs.existsSync(PID_FILE)) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {
    // Ignore cleanup errors
  }
}

// Graceful shutdown
function shutdown(): void {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log('\nShutting down server...');

  // Clean up PID file
  cleanupPidFile();

  // Close all WebSocket connections
  clients.forEach((client) => {
    client.close(1000, 'Server shutting down');
  });

  httpServer.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
