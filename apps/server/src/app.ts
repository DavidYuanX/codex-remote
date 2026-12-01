import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { PassThrough, pipeline } from "node:stream";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import {
  createSessionCookie,
  clearSessionCookie,
  RateLimiter,
  verifySessionCookie,
} from "./auth.js";
import type { ServerConfig } from "./config.js";
import type { Relay } from "./relay.js";
import { ReleaseService } from "./release-service.js";
import { clientIp, type Store } from "./store.js";
import type { AccessPermission, UserSummary } from "@codex-remote/protocol";

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
  ".pem": "text/plain; charset=utf-8",
  ".sig": "text/plain; charset=utf-8",
  ".gz": "application/gzip",
  ".zip": "application/zip",
  ".sha256": "text/plain; charset=utf-8",
};

const COMPRESSIBLE_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".map",
  ".svg",
  ".webmanifest",
]);

const LoginSchema = z.object({
  username: z.string().min(1).max(80).optional(),
  password: z.string().min(1).max(500),
});
const CreateUserSchema = z.object({
  username: z.string().min(2).max(80),
  displayName: z.string().max(120).optional(),
  password: z.string().min(8).max(500),
  role: z.enum(["admin", "member"]).default("member"),
});
const UpdateUserSchema = z.object({
  password: z.string().min(8).max(500).optional(),
  disabled: z.boolean().optional(),
});
const PairingCreateSchema = z.object({
  userId: z.string().min(1).optional(),
});
const ShareSchema = z.object({
  userId: z.string().min(1),
  permission: z.enum(["view", "control"]).default("view"),
});
const PairClaimSchema = z.object({
  code: z.string().min(4).max(64),
  name: z.string().min(1).max(100).default("Codex workstation"),
});
const HandoffCreateSchema = z.object({
  sourceDeviceId: z.string().min(1),
  threadId: z.string().min(1),
  targetUserId: z.string().min(1),
  note: z.string().max(20_000).default(""),
  bundle: z.record(z.unknown()),
});
const HandoffCompleteSchema = z.object({
  targetDeviceId: z.string().min(1),
  targetThreadId: z.string().min(1),
});
const HandoffFailureSchema = z.object({
  error: z.string().min(1).max(2_000),
});
const ReleaseApproveSchema = z.object({
  version: z.string().min(1).max(100),
  channel: z.enum(["stable", "beta"]).default("stable"),
});
const ReleaseSourceSchema = z.object({
  sourceUrl: z.string().trim().min(1).max(2_000),
  channel: z.enum(["stable", "beta"]).default("stable"),
});

const EventsQuerySchema = z.object({
  deviceId: z.string().min(1),
  threadId: z.string().min(1).optional(),
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

function normalizePairingCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function generatePairingCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = Buffer.alloc(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (value) => alphabet[value % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

export function buildApp(
  config: ServerConfig,
  store: Store,
  relay: Relay,
): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || "info",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
    bodyLimit: 1_000_000,
    trustProxy: config.trustProxy,
  });

  const sessionSecret = store.sessionSecret();
  const releases = new ReleaseService(config, store);
  const loginLimiter = new RateLimiter(8, 15 * 60_000);
  const pairLimiter = new RateLimiter(12, 15 * 60_000);

  function currentUser(cookieHeader: string | undefined) {
    const userId = verifySessionCookie(cookieHeader, sessionSecret);
    if (!userId) return null;
    const user = store.getUser(userId);
    return user && !user.disabledAt ? user : null;
  }

  function requireUser(
    request: { headers: { cookie?: string } },
    reply: any,
  ) {
    const user = currentUser(request.headers.cookie);
    if (!user) {
      reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    return user;
  }

  function requireAdmin(
    request: { headers: { cookie?: string } },
    reply: any,
  ) {
    const user = requireUser(request, reply);
    if (!user) return null;
    if (user.role !== "admin") {
      reply.code(403).send({ error: "Administrator permission required" });
      return null;
    }
    return user;
  }

  function publicUser(user: UserSummary) {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      role: user.role,
      createdAt: user.createdAt,
      disabledAt: user.disabledAt,
    };
  }

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  });

  app.get("/api/health", async () => ({
    status: "ok",
    version: config.version,
    time: Date.now(),
  }));

  app.get("/api/me", async (request) => {
    const user = currentUser(request.headers.cookie);
    return { authenticated: Boolean(user), user: user ? publicUser(user) : null };
  });

  app.post("/api/login", async (request, reply) => {
    const ip = clientIp(request);
    if (!loginLimiter.allow(ip)) {
      return reply.code(429).send({ error: "Too many login attempts" });
    }
    const parsed = LoginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Username and password are required" });
    }
    const username = parsed.data.username?.trim() || config.adminUsername;
    const user = store.verifyUser(username, parsed.data.password);
    if (!user) {
      store.audit("login.failed", ip);
      return reply.code(401).send({ error: "Invalid username or password" });
    }
    store.audit("login.succeeded", ip, user.id);
    reply.header(
      "Set-Cookie",
      createSessionCookie(sessionSecret, config.cookieSecure, user.id),
    );
    return { ok: true, user: publicUser(user) };
  });

  app.post("/api/logout", async (_request, reply) => {
    reply.header("Set-Cookie", clearSessionCookie(config.cookieSecure));
    return { ok: true };
  });

  app.get("/api/release/status", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    return releases.status();
  });

  app.post("/api/release/control/approve", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    const parsed = ReleaseApproveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid release approval" });
    try {
      return { approval: releases.approve(parsed.data, user.id) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/release/approved", async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    try {
      return releases.publicApproved(typeof query.channel === "string" ? query.channel : undefined);
    } catch (error) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put("/api/release/source", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    const parsed = ReleaseSourceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid release source" });
    try {
      return { source: releases.setSource(parsed.data) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/release/source/upgrade", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    try {
      return { result: await releases.upgradeFromSource(user.id) };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/release/source/query", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    try {
      return { result: await releases.querySource(user.id) };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/devices", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    return { devices: relay.devicesFor(user.id, user.role === "admin") };
  });

  app.patch("/api/devices/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Device name is required" });
    }
    if (!store.canManageDevice(user.id, params.data.id, user.role === "admin")) {
      return reply.code(403).send({ error: "Only the device owner can rename it" });
    }
    if (!store.renameDevice(params.data.id, parsed.data.name, user.id)) {
      return reply.code(404).send({ error: "Device not found" });
    }
    relay.notifyAccessChanged();
    return { ok: true, name: parsed.data.name };
  });

  app.delete("/api/devices/:id", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid device" });
    if (!store.canManageDevice(user.id, params.data.id, user.role === "admin")) {
      return reply.code(403).send({ error: "Only the device owner can revoke it" });
    }
    if (!store.revokeDevice(params.data.id, user.id)) {
      return reply.code(404).send({ error: "Device not found" });
    }
    relay.disconnectDevice(params.data.id);
    return { ok: true };
  });

  app.post("/api/pairing", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const parsed = PairingCreateSchema.safeParse(request.body || {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid pairing request" });
    const targetUserId = parsed.data.userId || user.id;
    if (targetUserId !== user.id && user.role !== "admin") {
      return reply.code(403).send({ error: "Only administrators can pair devices for other users" });
    }
    const targetUser = store.getUser(targetUserId);
    if (!targetUser || targetUser.disabledAt) {
      return reply.code(404).send({ error: "Target user not found" });
    }
    const code = generatePairingCode();
    const expiresAt = store.createPairingCode(normalizePairingCode(code), targetUserId);
    store.audit("pairing.created", `${targetUserId}:${clientIp(request)}`, user.id);
    return { code, expiresAt, userId: targetUserId };
  });

  app.post("/api/pairing/claim", async (request, reply) => {
    const ip = clientIp(request);
    if (!pairLimiter.allow(ip)) {
      return reply.code(429).send({ error: "Too many pairing attempts" });
    }
    const parsed = PairClaimSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Pairing code and device name are required" });
    }
    const result = store.claimPairingCode(
      normalizePairingCode(parsed.data.code),
      parsed.data.name,
    );
    if (!result) {
      store.audit("pairing.failed", ip);
      return reply.code(400).send({ error: "Pairing code is invalid or expired" });
    }
    return {
      deviceId: result.deviceId,
      token: result.token,
      userId: result.ownerUserId,
    };
  });

  app.get("/api/sessions", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    return {
      sessions: store.listSessionsForUser(user.id, false),
    };
  });

  app.get("/api/admin/sessions", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    return { sessions: store.listSessionsForUser(user.id, true) };
  });

  app.get("/api/events", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const parsed = EventsQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid query" });
    const query = parsed.data;
    const allowed = query.threadId
      ? store.canAccessSession(
          user.id,
          query.deviceId,
          query.threadId,
          "view",
          user.role === "admin",
        )
      : store.canAccessDevice(
          user.id,
          query.deviceId,
          "view",
          user.role === "admin",
        );
    if (!allowed) return reply.code(403).send({ error: "Forbidden" });
    return {
      events: store.listEvents(
        query.deviceId,
        query.threadId || null,
        query.after,
        query.limit,
      ),
    };
  });

  app.get("/api/users", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    return { users: store.listUsers().map(publicUser) };
  });

  app.get("/api/users/directory", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    return { users: store.listUserDirectory().map(publicUser) };
  });

  app.post("/api/users", async (request, reply) => {
    const user = requireAdmin(request, reply);
    if (!user) return;
    const parsed = CreateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || "Invalid user" });
    }
    try {
      const created = store.createUser({
        ...parsed.data,
        actorUserId: user.id,
      });
      return reply.code(201).send({ user: publicUser(created) });
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.patch("/api/users/:id", async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const parsed = UpdateUserSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Invalid user update" });
    }
    if (params.data.id === actor.id && parsed.data.disabled === true) {
      return reply.code(400).send({ error: "You cannot disable your own account" });
    }
    try {
      if (parsed.data.password !== undefined) {
        store.setUserPassword(params.data.id, parsed.data.password, actor.id);
      }
      if (parsed.data.disabled !== undefined) {
        store.setUserDisabled(params.data.id, parsed.data.disabled, actor.id);
      }
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const updated = store.getUser(params.data.id);
    return updated
      ? { user: publicUser(updated) }
      : reply.code(404).send({ error: "User not found" });
  });

  app.get("/api/devices/:id/shares", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid device" });
    if (!store.canManageDevice(user.id, params.data.id, user.role === "admin")) {
      return reply.code(403).send({ error: "Only the device owner can manage shares" });
    }
    return { shares: store.listDeviceShares(params.data.id) };
  });

  app.post("/api/devices/:id/shares", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const parsed = ShareSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Invalid share" });
    }
    if (!store.canManageDevice(user.id, params.data.id, user.role === "admin")) {
      return reply.code(403).send({ error: "Only the device owner can share it" });
    }
    try {
      const share = store.shareDevice({
        deviceId: params.data.id,
        userId: parsed.data.userId,
        permission: parsed.data.permission as AccessPermission,
        actorUserId: user.id,
      });
      relay.notifyAccessChanged();
      return reply.code(201).send({ share });
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.delete("/api/devices/:id/shares/:userId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z
      .object({ id: z.string().min(1), userId: z.string().min(1) })
      .safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid share" });
    if (!store.canManageDevice(user.id, params.data.id, user.role === "admin")) {
      return reply.code(403).send({ error: "Only the device owner can manage shares" });
    }
    if (!store.revokeDeviceShare(params.data.id, params.data.userId, user.id)) {
      return reply.code(404).send({ error: "Share not found" });
    }
    relay.notifyAccessChanged();
    return { ok: true };
  });

  app.get("/api/sessions/:deviceId/:threadId/shares", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z
      .object({ deviceId: z.string().min(1), threadId: z.string().min(1) })
      .safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid session" });
    if (
      !store.canManageSession(
        user.id,
        params.data.deviceId,
        params.data.threadId,
        user.role === "admin",
      )
    ) {
      return reply.code(403).send({ error: "Only the session owner can manage shares" });
    }
    return { shares: store.listSessionShares(params.data.deviceId, params.data.threadId) };
  });

  app.post("/api/sessions/:deviceId/:threadId/shares", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z
      .object({ deviceId: z.string().min(1), threadId: z.string().min(1) })
      .safeParse(request.params);
    const parsed = ShareSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Invalid share" });
    }
    if (
      !store.canManageSession(
        user.id,
        params.data.deviceId,
        params.data.threadId,
        user.role === "admin",
      )
    ) {
      return reply.code(403).send({ error: "Only the session owner can share it" });
    }
    try {
      const share = store.shareSession({
        deviceId: params.data.deviceId,
        threadId: params.data.threadId,
        userId: parsed.data.userId,
        permission: parsed.data.permission as AccessPermission,
        actorUserId: user.id,
      });
      relay.notifyAccessChanged();
      return reply.code(201).send({ share });
    } catch (error) {
      return reply.code(400).send({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.delete("/api/sessions/:deviceId/:threadId/shares/:userId", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z
      .object({
        deviceId: z.string().min(1),
        threadId: z.string().min(1),
        userId: z.string().min(1),
      })
      .safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid share" });
    if (
      !store.canManageSession(
        user.id,
        params.data.deviceId,
        params.data.threadId,
        user.role === "admin",
      )
    ) {
      return reply.code(403).send({ error: "Only the session owner can manage shares" });
    }
    if (
      !store.revokeSessionShare(
        params.data.deviceId,
        params.data.threadId,
        params.data.userId,
        user.id,
      )
    ) {
      return reply.code(404).send({ error: "Share not found" });
    }
    relay.notifyAccessChanged();
    return { ok: true };
  });

  app.post("/api/handoffs", { bodyLimit: 25_000_000 }, async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const parsed = HandoffCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid handoff request" });
    if (!store.canManageSession(
      user.id,
      parsed.data.sourceDeviceId,
      parsed.data.threadId,
      user.role === "admin",
    )) {
      return reply.code(403).send({ error: "Only the session owner can create a handoff" });
    }
    const target = store.getUser(parsed.data.targetUserId);
    if (!target || target.disabledAt) {
      return reply.code(404).send({ error: "Target user not found" });
    }
    const bundle = parsed.data.bundle as Record<string, any>;
    const handoffId = String(bundle.handoffId || "");
    if (
      bundle.schemaVersion !== 1 ||
      !/^[a-f0-9-]{16,64}$/i.test(handoffId) ||
      bundle.source?.deviceId !== parsed.data.sourceDeviceId ||
      bundle.source?.threadId !== parsed.data.threadId ||
      !Array.isArray(bundle.transcript) ||
      !Array.isArray(bundle.artifacts) ||
      typeof bundle.handoffMarkdown !== "string"
    ) {
      return reply.code(400).send({ error: "Invalid handoff bundle" });
    }
    if (store.getHandoff(handoffId)) {
      return reply.code(409).send({ error: "Handoff already exists" });
    }
    const contents = `${JSON.stringify(bundle)}\n`;
    const bytes = Buffer.byteLength(contents);
    if (bytes > 24_000_000) {
      return reply.code(413).send({ error: "Handoff bundle is too large" });
    }
    const directory = path.join(config.dataDir, "handoffs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const bundlePath = path.join(directory, `${handoffId}.json`);
    writeFileSync(bundlePath, contents, { mode: 0o600 });
    const session = store.getSession(parsed.data.sourceDeviceId, parsed.data.threadId);
    const handoff = store.createHandoff({
      id: handoffId,
      sourceUserId: user.id,
      sourceDeviceId: parsed.data.sourceDeviceId,
      sourceThreadId: parsed.data.threadId,
      sourceSessionName: session?.name || session?.preview || null,
      targetUserId: parsed.data.targetUserId,
      note: parsed.data.note,
      bundlePath,
      bundleBytes: bytes,
      bundleSha256: createHash("sha256").update(contents).digest("hex"),
    });
    return reply.code(201).send({ handoff });
  });

  app.get("/api/handoffs", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const handoffs = store.listHandoffsForUser(user.id);
    return {
      incoming: handoffs.filter((entry) => entry.targetUserId === user.id),
      outgoing: handoffs.filter((entry) => entry.sourceUserId === user.id),
    };
  });

  app.get("/api/handoffs/:id/bundle", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid handoff" });
    const bundlePath = store.getHandoffBundlePath(params.data.id, user.id);
    if (!bundlePath || !existsSync(bundlePath)) {
      return reply.code(404).send({ error: "Handoff bundle not found" });
    }
    return JSON.parse(readFileSync(bundlePath, "utf8"));
  });

  app.post("/api/handoffs/:id/accept", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid handoff" });
    const handoff = store.acceptHandoff(params.data.id, user.id);
    return handoff
      ? { handoff }
      : reply.code(404).send({ error: "Pending handoff not found" });
  });

  app.post("/api/handoffs/:id/complete", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const parsed = HandoffCompleteSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Invalid handoff completion" });
    }
    if (!store.canAccessDevice(
      user.id,
      parsed.data.targetDeviceId,
      "control",
      user.role === "admin",
    )) {
      return reply.code(403).send({ error: "Target device control permission required" });
    }
    const handoff = store.completeHandoff({
      id: params.data.id,
      targetUserId: user.id,
      targetDeviceId: parsed.data.targetDeviceId,
      targetThreadId: parsed.data.targetThreadId,
    });
    if (!handoff) return reply.code(404).send({ error: "Accepted handoff not found" });
    relay.notifyAccessChanged();
    return { handoff };
  });

  app.post("/api/handoffs/:id/fail", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const parsed = HandoffFailureSchema.safeParse(request.body);
    if (!params.success || !parsed.success) {
      return reply.code(400).send({ error: "Invalid handoff failure" });
    }
    const handoff = store.failHandoff(params.data.id, user.id, parsed.data.error);
    return handoff
      ? { handoff }
      : reply.code(404).send({ error: "Pending handoff not found" });
  });

  app.post("/api/handoffs/:id/decline", async (request, reply) => {
    const user = requireUser(request, reply);
    if (!user) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid handoff" });
    const handoff = store.declineHandoff(params.data.id, user.id);
    return handoff
      ? { handoff }
      : reply.code(404).send({ error: "Pending handoff not found" });
  });

  app.setNotFoundHandler((request, reply) => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return reply.code(404).send({ error: "Not found" });
    }
    if (request.url.startsWith("/api/") || request.url.startsWith("/ws/")) {
      return reply.code(404).send({ error: "Not found" });
    }
    return serveFile(request, reply, config.webDist, true);
  });

  app.get("/releases/*", (request, reply) => {
    return serveFile(request, reply, config.releasesDir, false, "/releases");
  });

  return app;
}

type StaticRequest = {
  url: string;
  headers: Record<string, string | string[] | undefined>;
};

function acceptsEncoding(header: string, encoding: "br" | "gzip"): boolean {
  return header.split(",").some((part) => {
    const [name, ...parameters] = part.trim().toLowerCase().split(";");
    if (name !== encoding) return false;
    const quality = parameters.find((parameter) => parameter.trim().startsWith("q="));
    return !quality || Number(quality.split("=")[1]) > 0;
  });
}

function selectEncoding(
  acceptEncoding: string | string[] | undefined,
  extension: string,
): "br" | "gzip" | null {
  if (!COMPRESSIBLE_EXTENSIONS.has(extension) || !acceptEncoding) return null;
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding;
  if (acceptsEncoding(header, "br")) return "br";
  if (acceptsEncoding(header, "gzip")) return "gzip";
  return null;
}

function compressedFile(filePath: string, encoding: "br" | "gzip") {
  const output = new PassThrough();
  const compressor =
    encoding === "br"
      ? createBrotliCompress({
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
        })
      : createGzip({ level: 6 });
  pipeline(createReadStream(filePath), compressor, output, (error) => {
    if (error) output.destroy(error);
  });
  return output;
}

export function serveFile(
  request: StaticRequest,
  reply: any,
  webDist: string,
  fallbackToIndex: boolean,
  urlPrefix = "",
) {
  const url = new URL(request.url, "http://localhost");
  let pathname = decodeURIComponent(url.pathname);
  if (urlPrefix && pathname.startsWith(urlPrefix)) {
    pathname = pathname.slice(urlPrefix.length) || "/";
  }
  if (pathname === "/") pathname = "/index.html";
  let filePath = path.resolve(webDist, `.${pathname}`);
  const root = path.resolve(webDist);
  if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
    return reply.code(403).send({ error: "Forbidden" });
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    if (!fallbackToIndex) return reply.code(404).send({ error: "Not found" });
    filePath = path.join(root, "index.html");
  }
  if (!existsSync(filePath)) {
    return reply
      .code(503)
      .type("text/plain; charset=utf-8")
      .send("Web UI is not built. Run pnpm build first.");
  }
  const ext = path.extname(filePath).toLowerCase();
  const isAsset = pathname.startsWith("/assets/");
  reply.header(
    "Cache-Control",
    isAsset ? "public, max-age=31536000, immutable" : "no-cache",
  );
  reply.type(MIME_TYPES[ext] || "application/octet-stream");
  if (ext === ".docx") reply.header("Content-Disposition", 'attachment; filename="codex-remote-guide.docx"');
  if (COMPRESSIBLE_EXTENSIONS.has(ext)) reply.header("Vary", "Accept-Encoding");
  const encoding = selectEncoding(request.headers["accept-encoding"], ext);
  if (!encoding) return reply.send(createReadStream(filePath));
  reply.header("Content-Encoding", encoding);
  return reply.send(compressedFile(filePath, encoding));
}
