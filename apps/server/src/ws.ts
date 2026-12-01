import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  originAllowed,
  parseCookies,
  verifySessionCookie,
} from "./auth.js";
import type { ServerConfig } from "./config.js";
import type { Relay } from "./relay.js";
import type { Store } from "./store.js";

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}

export function installWebSocketServer(
  server: Server,
  relay: Relay,
  store: Store,
  config: ServerConfig,
): () => void {
  const wss = new WebSocketServer({ noServer: true });
  const sessionSecret = store.sessionSecret();
  const alive = new WeakSet<WebSocket>();

  wss.on("connection", () => {});

  server.on("upgrade", (request, socket, head) => {
    let url: URL;
    try {
      url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    } catch {
      reject(socket, 400, "Bad Request");
      return;
    }

    if (url.pathname === "/ws/connector") {
      const token = bearerToken(request);
      const device = token ? store.getDeviceByToken(token) : null;
      if (!device) {
        reject(socket, 401, "Unauthorized");
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
        relay.attachConnector(device.id, ws, device.ownerUserId);
        store.touchDevice(device.id);
      });
      return;
    }

    if (url.pathname === "/ws/client") {
      if (
        !originAllowed(
          request.headers.origin,
          request.headers.host,
          config.allowedOrigins,
        )
      ) {
        reject(socket, 403, "Forbidden");
        return;
      }
      const cookie = parseCookies(request.headers.cookie).cr_session;
      const userId = verifySessionCookie(`cr_session=${cookie || ""}`, sessionSecret);
      const user = userId ? store.getUser(userId) : null;
      if (!user || user.disabledAt) {
        reject(socket, 401, "Unauthorized");
        return;
      }
      const afterParam = url.searchParams.get("after");
      const afterSeq = afterParam === null ? null : Number(afterParam);
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
        relay.attachClient(
          ws,
          { userId: user.id, isAdmin: user.role === "admin" },
          afterSeq !== null && Number.isSafeInteger(afterSeq) && afterSeq >= 0
            ? afterSeq
            : undefined,
        );
      });
      return;
    }

    reject(socket, 404, "Not Found");
  });

  wss.on("connection", (socket) => {
    alive.add(socket);
    socket.on("pong", () => alive.add(socket));
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!alive.has(socket)) {
        socket.terminate();
        continue;
      }
      alive.delete(socket);
      socket.ping();
    }
  }, 30_000);
  heartbeat.unref();

  return () => {
    clearInterval(heartbeat);
    for (const socket of wss.clients) socket.close(1001, "Server shutting down");
    wss.close();
  };
}
