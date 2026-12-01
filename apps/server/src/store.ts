import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { FastifyRequest } from "fastify";
import type {
  AccessPermission,
  DeviceSummary,
  HandoffStatus,
  HandoffSummary,
  RelayEvent,
  SessionSummary,
  StoredRelayEvent,
  UserRole,
  UserSummary,
} from "@codex-remote/protocol";
import { hashPassword, hashToken, verifyPassword } from "./auth.js";

type Row = Record<string, any>;

export type UserRecord = UserSummary & {
  passwordHash: string;
};

export type DeviceRecord = {
  id: string;
  name: string;
  tokenHash: string;
  ownerUserId: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
};

export type DeviceShareRecord = {
  deviceId: string;
  userId: string;
  username: string;
  displayName: string;
  permission: AccessPermission;
  createdAt: number;
};

export type SessionShareRecord = {
  deviceId: string;
  threadId: string;
  userId: string;
  username: string;
  displayName: string;
  permission: AccessPermission;
  createdAt: number;
};

const ACCESS_RANK: Record<AccessPermission, number> = {
  view: 1,
  control: 2,
};

function stronger(
  left: AccessPermission | "owner" | null,
  right: AccessPermission | null,
): AccessPermission | "owner" | null {
  if (left === "owner") return left;
  if (!left) return right;
  if (!right) return left;
  return ACCESS_RANK[right] > ACCESS_RANK[left] ? right : left;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(
    dataDir: string,
    private readonly retentionDays: number,
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "codex-remote.sqlite"));
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        created_at INTEGER NOT NULL,
        disabled_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        owner_user_id TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS device_shares (
        device_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('view', 'control')),
        created_by_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS threads (
        device_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS session_shares (
        device_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('view', 'control')),
        created_by_user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, thread_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS session_archives (
        device_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, thread_id)
      );

      CREATE INDEX IF NOT EXISTS session_archives_time_idx
        ON session_archives (archived_at DESC);

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        source_user_id TEXT NOT NULL,
        source_display_name TEXT NOT NULL,
        source_device_id TEXT NOT NULL,
        source_device_name TEXT,
        source_thread_id TEXT NOT NULL,
        source_session_name TEXT,
        target_user_id TEXT NOT NULL,
        target_display_name TEXT NOT NULL,
        note TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'completed', 'declined', 'failed')),
        bundle_path TEXT NOT NULL,
        bundle_bytes INTEGER NOT NULL,
        bundle_sha256 TEXT NOT NULL,
        target_device_id TEXT,
        target_device_name TEXT,
        target_thread_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        accepted_at INTEGER,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS handoffs_target_idx
        ON handoffs (target_user_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS handoffs_source_idx
        ON handoffs (source_user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        thread_id TEXT,
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE (device_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS events_thread_idx
        ON events (device_id, thread_id, seq);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_user_id TEXT,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    // Upgrade databases created by the original single-admin release.
    this.ensureColumn("devices", "owner_user_id", "TEXT");
    this.ensureColumn("pairing_codes", "user_id", "TEXT");
    this.ensureColumn("audit_log", "actor_user_id", "TEXT");
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS devices_owner_idx ON devices (owner_user_id, revoked_at);
      CREATE INDEX IF NOT EXISTS device_shares_user_idx ON device_shares (user_id);
      CREATE INDEX IF NOT EXISTS session_shares_user_idx
        ON session_shares (user_id, device_id, thread_id);
      CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_log (actor_user_id, created_at DESC);
    `);
  }

  private ensureColumn(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (columns.some((entry) => String(entry.name) === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  ensureAdmin(username: string, password: string): UserRecord {
    const count = this.countUsers();
    if (count === 0) {
      const legacyHash = this.getSetting("admin_password_hash");
      const passwordHash = legacyHash || (password ? hashPassword(password) : "");
      if (!passwordHash) {
        throw new Error(
          "ADMIN_PASSWORD is required for the first start. Set it to a strong password and restart.",
        );
      }
      const userId = `usr_${randomBytes(9).toString("hex")}`;
      this.db
        .prepare(`
          INSERT INTO users (id, username, display_name, password_hash, role, created_at, disabled_at)
          VALUES (?, ?, ?, ?, 'admin', ?, NULL)
        `)
        .run(userId, username || "admin", username || "admin", passwordHash, Date.now());
      this.setSetting("admin_password_hash", passwordHash);
      this.assignOrphanedRecords(userId);
      return this.requireUser(userId);
    }

    const admin = this.db
      .prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1")
      .get() as Row | undefined;
    if (!admin) {
      throw new Error("No administrator account exists in the database.");
    }
    const userId = String(admin.id);
    this.assignOrphanedRecords(userId);
    return this.userFromRow(admin);
  }

  private assignOrphanedRecords(userId: string): void {
    this.db.prepare("UPDATE devices SET owner_user_id = ? WHERE owner_user_id IS NULL").run(userId);
    this.db.prepare("UPDATE pairing_codes SET user_id = ? WHERE user_id IS NULL").run(userId);
  }

  countUsers(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM users").get() as Row;
    return Number(row.count || 0);
  }

  createUser(input: {
    username: string;
    displayName?: string;
    password: string;
    role?: UserRole;
    actorUserId?: string | null;
  }): UserRecord {
    const username = input.username.trim();
    if (!/^[A-Za-z0-9._-]{2,80}$/.test(username)) {
      throw new Error("Username must be 2-80 characters and use letters, digits, dot, dash or underscore");
    }
    if (input.password.length < 8) {
      throw new Error("Password must be at least 8 characters");
    }
    const userId = `usr_${randomBytes(9).toString("hex")}`;
    try {
      this.db
        .prepare(`
          INSERT INTO users (id, username, display_name, password_hash, role, created_at, disabled_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
        `)
        .run(
          userId,
          username,
          input.displayName?.trim() || username,
          hashPassword(input.password),
          input.role || "member",
          Date.now(),
        );
    } catch (error) {
      if (error instanceof Error && /UNIQUE/i.test(error.message)) {
        throw new Error("Username already exists");
      }
      throw error;
    }
    this.audit("user.created", `${userId}:${username}`, input.actorUserId || null);
    return this.requireUser(userId);
  }

  getUser(userId: string): UserRecord | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Row | undefined;
    return row ? this.userFromRow(row) : null;
  }

  getUserByUsername(username: string): UserRecord | null {
    const row = this.db
      .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
      .get(username.trim()) as Row | undefined;
    return row ? this.userFromRow(row) : null;
  }

  verifyUser(username: string, password: string): UserRecord | null {
    const user = this.getUserByUsername(username);
    if (!user || user.disabledAt || !verifyPassword(password, user.passwordHash)) return null;
    return user;
  }

  listUsers(): UserSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM users ORDER BY created_at ASC")
      .all() as Row[];
    return rows.map((row) => this.userSummaryFromRow(row));
  }

  listUserDirectory(): UserSummary[] {
    const rows = this.db
      .prepare("SELECT * FROM users WHERE disabled_at IS NULL ORDER BY display_name COLLATE NOCASE ASC, username COLLATE NOCASE ASC")
      .all() as Row[];
    return rows.map((row) => this.userSummaryFromRow(row));
  }

  setUserDisabled(userId: string, disabled: boolean, actorUserId: string): boolean {
    if (disabled) {
      const target = this.getUser(userId);
      if (target?.role === "admin") {
        const row = this.db
          .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled_at IS NULL")
          .get() as Row;
        if (Number(row.count || 0) <= 1) {
          throw new Error("At least one active administrator is required");
        }
      }
    }
    const result = this.db
      .prepare("UPDATE users SET disabled_at = ? WHERE id = ?")
      .run(disabled ? Date.now() : null, userId);
    if (Number(result.changes) > 0) {
      this.audit(disabled ? "user.disabled" : "user.enabled", userId, actorUserId);
      return true;
    }
    return false;
  }

  setUserPassword(userId: string, password: string, actorUserId: string): boolean {
    if (password.length < 8) throw new Error("Password must be at least 8 characters");
    const result = this.db
      .prepare("UPDATE users SET password_hash = ? WHERE id = ?")
      .run(hashPassword(password), userId);
    if (Number(result.changes) > 0) {
      this.audit("user.password.changed", userId, actorUserId);
      return true;
    }
    return false;
  }

  sessionSecret(): string {
    const existing = this.getSetting("session_secret");
    if (existing) return existing;
    const secret = randomBytes(48).toString("base64url");
    this.setSetting("session_secret", secret);
    return secret;
  }

  getSetting(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  createPairingCode(code: string, userId: string): number {
    const expiresAt = Date.now() + 10 * 60_000;
    this.db
      .prepare(
        "INSERT INTO pairing_codes (code_hash, user_id, expires_at, used_at) VALUES (?, ?, ?, NULL)",
      )
      .run(hashToken(code), userId, expiresAt);
    return expiresAt;
  }

  claimPairingCode(
    code: string,
    deviceName: string,
  ): { deviceId: string; token: string; ownerUserId: string } | null {
    const now = Date.now();
    const codeHash = hashToken(code);
    const row = this.db
      .prepare(`
        SELECT p.user_id, p.expires_at, p.used_at
        FROM pairing_codes p
        JOIN users u ON u.id = p.user_id AND u.disabled_at IS NULL
        WHERE p.code_hash = ?
      `)
      .get(codeHash) as Row | undefined;
    if (!row || row.used_at || Number(row.expires_at) < now) return null;
    const ownerUserId = row.user_id ? String(row.user_id) : null;
    if (!ownerUserId) return null;

    const result = this.db
      .prepare("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
      .run(now, codeHash);
    if (Number(result.changes) !== 1) return null;

    const deviceId = `dev_${randomBytes(9).toString("hex")}`;
    const token = `crt_${randomBytes(32).toString("base64url")}`;
    this.db
      .prepare(`
        INSERT INTO devices (id, name, token_hash, owner_user_id, created_at, last_seen_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, NULL, NULL)
      `)
      .run(deviceId, deviceName, hashToken(token), ownerUserId, now);
    this.audit("device.paired", `${deviceId}:${deviceName}`, ownerUserId);
    return { deviceId, token, ownerUserId };
  }

  getDeviceByToken(token: string): DeviceRecord | null {
    const row = this.db
      .prepare(`
        SELECT id, name, token_hash, owner_user_id, created_at, last_seen_at, revoked_at
        FROM devices WHERE token_hash = ?
      `)
      .get(hashToken(token)) as Row | undefined;
    if (!row || row.revoked_at) return null;
    return this.deviceFromRow(row);
  }

  touchDevice(deviceId: string): void {
    this.db
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
      .run(Date.now(), deviceId);
  }

  listDevices(): DeviceRecord[] {
    const rows = this.db
      .prepare(`
        SELECT id, name, token_hash, owner_user_id, created_at, last_seen_at, revoked_at
        FROM devices WHERE revoked_at IS NULL ORDER BY created_at ASC
      `)
      .all() as Row[];
    return rows.map((row) => this.deviceFromRow(row));
  }

  listDevicesForUser(userId: string, isAdmin: boolean): DeviceRecord[] {
    if (isAdmin) return this.listDevices();
    const rows = this.db
      .prepare(`
        SELECT DISTINCT d.id, d.name, d.token_hash, d.owner_user_id,
               d.created_at, d.last_seen_at, d.revoked_at
        FROM devices d
        LEFT JOIN device_shares s ON s.device_id = d.id AND s.user_id = ?
        WHERE d.revoked_at IS NULL
          AND (d.owner_user_id = ? OR s.user_id IS NOT NULL)
        ORDER BY d.created_at ASC
      `)
      .all(userId, userId) as Row[];
    return rows.map((row) => this.deviceFromRow(row));
  }

  renameDevice(deviceId: string, name: string, actorUserId?: string | null): boolean {
    const normalized = name.trim();
    if (!normalized) return false;
    const row = this.db
      .prepare("SELECT name FROM devices WHERE id = ? AND revoked_at IS NULL")
      .get(deviceId) as Row | undefined;
    if (!row) return false;
    const result = this.db
      .prepare("UPDATE devices SET name = ? WHERE id = ? AND revoked_at IS NULL")
      .run(normalized, deviceId);
    if (Number(result.changes) === 0) return false;
    this.audit(
      "device.renamed",
      `${deviceId}:${String(row.name)}->${normalized}`,
      actorUserId || null,
    );
    return true;
  }

  revokeDevice(deviceId: string, actorUserId?: string | null): boolean {
    const result = this.db
      .prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(Date.now(), deviceId);
    if (Number(result.changes) > 0) {
      this.db.prepare("DELETE FROM device_shares WHERE device_id = ?").run(deviceId);
      this.db.prepare("DELETE FROM session_shares WHERE device_id = ?").run(deviceId);
      this.audit("device.revoked", deviceId, actorUserId || null);
    }
    return Number(result.changes) > 0;
  }

  devicesWithPresence(
    online: Set<string>,
    userId: string,
    isAdmin: boolean,
  ): DeviceSummary[] {
    const devices = this.listDevicesForUser(userId, isAdmin);
    return devices.map((device) => {
      const owner = device.ownerUserId ? this.getUser(device.ownerUserId) : null;
      return {
        id: device.id,
        name: device.name,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
        online: online.has(device.id),
        ownerUserId: device.ownerUserId,
        ownerName: owner?.displayName || owner?.username || null,
        permission: this.permissionForDevice(userId, device.id, isAdmin) || undefined,
      };
    });
  }

  permissionForDevice(
    userId: string,
    deviceId: string,
    isAdmin: boolean,
  ): "owner" | AccessPermission | null {
    const device = this.db
      .prepare("SELECT owner_user_id FROM devices WHERE id = ? AND revoked_at IS NULL")
      .get(deviceId) as Row | undefined;
    if (!device) return null;
    if (device.owner_user_id === userId) return "owner";
    if (isAdmin) return "control";
    const row = this.db
      .prepare("SELECT permission FROM device_shares WHERE device_id = ? AND user_id = ?")
      .get(deviceId, userId) as Row | undefined;
    return row ? (String(row.permission) as AccessPermission) : null;
  }

  canAccessDevice(
    userId: string,
    deviceId: string,
    permission: AccessPermission,
    isAdmin: boolean,
  ): boolean {
    const actual = this.permissionForDevice(userId, deviceId, isAdmin);
    if (actual === "owner") return true;
    if (!actual) return false;
    return ACCESS_RANK[actual] >= ACCESS_RANK[permission];
  }

  canManageDevice(userId: string, deviceId: string, isAdmin: boolean): boolean {
    if (isAdmin) return true;
    return this.permissionForDevice(userId, deviceId, isAdmin) === "owner";
  }

  shareDevice(input: {
    deviceId: string;
    userId: string;
    permission: AccessPermission;
    actorUserId: string;
  }): DeviceShareRecord {
    const target = this.getUser(input.userId);
    if (!target || target.disabledAt) throw new Error("Target user is not active");
    const device = this.db
      .prepare("SELECT owner_user_id FROM devices WHERE id = ? AND revoked_at IS NULL")
      .get(input.deviceId) as Row | undefined;
    if (!device) throw new Error("Device not found");
    if (String(device.owner_user_id) === input.userId) {
      throw new Error("Device owner already has full access");
    }
    this.db
      .prepare(`
        INSERT INTO device_shares (device_id, user_id, permission, created_by_user_id, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(device_id, user_id) DO UPDATE SET
          permission = excluded.permission,
          created_by_user_id = excluded.created_by_user_id,
          created_at = excluded.created_at
      `)
      .run(input.deviceId, input.userId, input.permission, input.actorUserId, Date.now());
    this.audit(
      "device.shared",
      `${input.deviceId}:${input.userId}:${input.permission}`,
      input.actorUserId,
    );
    return this.listDeviceShares(input.deviceId).find((entry) => entry.userId === input.userId)!;
  }

  revokeDeviceShare(deviceId: string, userId: string, actorUserId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM device_shares WHERE device_id = ? AND user_id = ?")
      .run(deviceId, userId);
    if (Number(result.changes) > 0) {
      this.audit("device.share.revoked", `${deviceId}:${userId}`, actorUserId);
      return true;
    }
    return false;
  }

  listDeviceShares(deviceId: string): DeviceShareRecord[] {
    const rows = this.db
      .prepare(`
        SELECT s.device_id, s.user_id, u.username, u.display_name, s.permission, s.created_at
        FROM device_shares s
        JOIN users u ON u.id = s.user_id
        WHERE s.device_id = ?
        ORDER BY u.display_name COLLATE NOCASE ASC, u.username COLLATE NOCASE ASC
      `)
      .all(deviceId) as Row[];
    return rows.map((row) => ({
      deviceId: String(row.device_id),
      userId: String(row.user_id),
      username: String(row.username),
      displayName: String(row.display_name),
      permission: String(row.permission) as AccessPermission,
      createdAt: Number(row.created_at),
    }));
  }

  replaceSessionsForDevice(deviceId: string, sessions: SessionSummary[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const upsert = this.db.prepare(`
        INSERT INTO threads (device_id, thread_id, payload, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(device_id, thread_id) DO UPDATE SET
          payload = excluded.payload,
          updated_at = excluded.updated_at
      `);
      for (const session of sessions) {
        upsert.run(deviceId, session.threadId, JSON.stringify(session), session.updatedAt);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  upsertSession(session: SessionSummary): void {
    this.db
      .prepare(`
        INSERT INTO threads (device_id, thread_id, payload, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(device_id, thread_id) DO UPDATE SET
          payload = excluded.payload,
          updated_at = excluded.updated_at
      `)
      .run(session.deviceId, session.threadId, JSON.stringify(session), session.updatedAt);
  }

  listSessions(): SessionSummary[] {
    const rows = this.db
      .prepare(`
        SELECT t.payload, a.archived_at
        FROM threads t
        LEFT JOIN session_archives a
          ON a.device_id = t.device_id AND a.thread_id = t.thread_id
        ORDER BY
          CASE WHEN a.archived_at IS NULL THEN 0 ELSE 1 END,
          t.updated_at DESC,
          t.thread_id ASC
      `)
      .all() as Row[];
    return rows.map((row) => this.sessionFromRow(row));
  }

  listSessionsForUser(userId: string, isAdmin: boolean): SessionSummary[] {
    const rows = this.db
      .prepare(`
        SELECT t.payload, a.archived_at, d.owner_user_id AS owner_user_id,
               d.name AS device_name, u.display_name AS owner_name,
               ss.permission AS session_permission,
               ds.permission AS device_permission
        FROM threads t
        JOIN devices d ON d.id = t.device_id AND d.revoked_at IS NULL
        LEFT JOIN users u ON u.id = d.owner_user_id
        LEFT JOIN device_shares ds ON ds.device_id = d.id AND ds.user_id = ?
        LEFT JOIN session_shares ss
          ON ss.device_id = t.device_id AND ss.thread_id = t.thread_id AND ss.user_id = ?
        LEFT JOIN session_archives a
          ON a.device_id = t.device_id AND a.thread_id = t.thread_id
        WHERE ? = 1 OR d.owner_user_id = ? OR ds.user_id IS NOT NULL OR ss.user_id IS NOT NULL
        ORDER BY
          CASE WHEN a.archived_at IS NULL THEN 0 ELSE 1 END,
          t.updated_at DESC,
          t.thread_id ASC
      `)
      .all(userId, userId, isAdmin ? 1 : 0, userId) as Row[];
    return rows.map((row) => this.sessionFromRow(row, userId, isAdmin));
  }

  getSession(deviceId: string, threadId: string): SessionSummary | null {
    const row = this.db
      .prepare(`
        SELECT t.payload, a.archived_at
        FROM threads t
        LEFT JOIN session_archives a
          ON a.device_id = t.device_id AND a.thread_id = t.thread_id
        WHERE t.device_id = ? AND t.thread_id = ?
      `)
      .get(deviceId, threadId) as Row | undefined;
    return row ? this.sessionFromRow(row) : null;
  }

  getSessionForUser(
    userId: string,
    deviceId: string,
    threadId: string,
    isAdmin: boolean,
  ): SessionSummary | null {
    const rows = this.db
      .prepare(`
        SELECT t.payload, a.archived_at, d.owner_user_id AS owner_user_id,
               d.name AS device_name,
               ss.permission AS session_permission,
               ds.permission AS device_permission
        FROM threads t
        JOIN devices d ON d.id = t.device_id AND d.revoked_at IS NULL
        LEFT JOIN device_shares ds ON ds.device_id = d.id AND ds.user_id = ?
        LEFT JOIN session_shares ss
          ON ss.device_id = t.device_id AND ss.thread_id = t.thread_id AND ss.user_id = ?
        LEFT JOIN session_archives a
          ON a.device_id = t.device_id AND a.thread_id = t.thread_id
        WHERE t.device_id = ? AND t.thread_id = ?
          AND (? = 1 OR d.owner_user_id = ? OR ds.user_id IS NOT NULL OR ss.user_id IS NOT NULL)
      `)
      .all(userId, userId, deviceId, threadId, isAdmin ? 1 : 0, userId) as Row[];
    const row = rows[0];
    return row ? this.sessionFromRow(row, userId, isAdmin) : null;
  }

  permissionForSession(
    userId: string,
    deviceId: string,
    threadId: string,
    isAdmin: boolean,
  ): "owner" | AccessPermission | null {
    if (isAdmin) return "control";
    const row = this.db
      .prepare(`
        SELECT d.owner_user_id,
               ss.permission AS session_permission,
               ds.permission AS device_permission
        FROM devices d
        LEFT JOIN device_shares ds ON ds.device_id = d.id AND ds.user_id = ?
        LEFT JOIN session_shares ss
          ON ss.device_id = ? AND ss.thread_id = ? AND ss.user_id = ?
        WHERE d.id = ? AND d.revoked_at IS NULL
      `)
      .get(userId, deviceId, threadId, userId, deviceId) as Row | undefined;
    if (!row) return null;
    if (row.owner_user_id === userId) return "owner";
    return stronger(
      (row.session_permission as AccessPermission | null) || null,
      (row.device_permission as AccessPermission | null) || null,
    );
  }

  canAccessSession(
    userId: string,
    deviceId: string,
    threadId: string,
    permission: AccessPermission,
    isAdmin: boolean,
  ): boolean {
    const actual = this.permissionForSession(userId, deviceId, threadId, isAdmin);
    if (actual === "owner") return true;
    if (!actual) return false;
    return ACCESS_RANK[actual] >= ACCESS_RANK[permission];
  }

  hasAnySessionAccess(
    userId: string,
    deviceId: string,
    permission: AccessPermission,
    isAdmin: boolean,
  ): boolean {
    if (isAdmin) return true;
    const row = this.db
      .prepare(`
        SELECT 1 AS allowed
        FROM threads t
        JOIN devices d ON d.id = t.device_id AND d.revoked_at IS NULL
        LEFT JOIN device_shares ds ON ds.device_id = d.id AND ds.user_id = ?
        LEFT JOIN session_shares ss
          ON ss.device_id = t.device_id AND ss.thread_id = t.thread_id AND ss.user_id = ?
        WHERE t.device_id = ?
          AND (
            d.owner_user_id = ?
            OR ds.user_id IS NOT NULL
            OR ss.user_id IS NOT NULL
          )
          AND (
            d.owner_user_id = ?
            OR ds.permission = 'control'
            OR ss.permission = 'control'
            OR ? = 'view'
          )
        LIMIT 1
      `)
      .get(userId, userId, deviceId, userId, userId, permission) as Row | undefined;
    return Boolean(row);
  }

  canManageSession(
    userId: string,
    deviceId: string,
    threadId: string,
    isAdmin: boolean,
  ): boolean {
    if (isAdmin) return true;
    return this.permissionForSession(userId, deviceId, threadId, isAdmin) === "owner";
  }

  setSessionArchived(
    deviceId: string,
    threadId: string,
    archived: boolean,
    actorUserId?: string | null,
  ): SessionSummary | null {
    const session = this.getSession(deviceId, threadId);
    if (!session) return null;
    if (archived) {
      this.db
        .prepare(`
          INSERT INTO session_archives (device_id, thread_id, archived_at)
          VALUES (?, ?, ?)
          ON CONFLICT(device_id, thread_id) DO UPDATE SET archived_at = excluded.archived_at
        `)
        .run(deviceId, threadId, Date.now());
    } else {
      this.db
        .prepare("DELETE FROM session_archives WHERE device_id = ? AND thread_id = ?")
        .run(deviceId, threadId);
    }
    this.audit(
      archived ? "session.archived" : "session.unarchived",
      `${deviceId}:${threadId}`,
      actorUserId || null,
    );
    return this.getSession(deviceId, threadId);
  }

  shareSession(input: {
    deviceId: string;
    threadId: string;
    userId: string;
    permission: AccessPermission;
    actorUserId: string;
  }): SessionShareRecord {
    const target = this.getUser(input.userId);
    if (!target || target.disabledAt) throw new Error("Target user is not active");
    if (!this.getSession(input.deviceId, input.threadId)) throw new Error("Session not found");
    this.db
      .prepare(`
        INSERT INTO session_shares
          (device_id, thread_id, user_id, permission, created_by_user_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, thread_id, user_id) DO UPDATE SET
          permission = excluded.permission,
          created_by_user_id = excluded.created_by_user_id,
          created_at = excluded.created_at
      `)
      .run(
        input.deviceId,
        input.threadId,
        input.userId,
        input.permission,
        input.actorUserId,
        Date.now(),
      );
    this.audit(
      "session.shared",
      `${input.deviceId}:${input.threadId}:${input.userId}:${input.permission}`,
      input.actorUserId,
    );
    return this.listSessionShares(input.deviceId, input.threadId).find(
      (entry) => entry.userId === input.userId,
    )!;
  }

  revokeSessionShare(
    deviceId: string,
    threadId: string,
    userId: string,
    actorUserId: string,
  ): boolean {
    const result = this.db
      .prepare("DELETE FROM session_shares WHERE device_id = ? AND thread_id = ? AND user_id = ?")
      .run(deviceId, threadId, userId);
    if (Number(result.changes) > 0) {
      this.audit("session.share.revoked", `${deviceId}:${threadId}:${userId}`, actorUserId);
      return true;
    }
    return false;
  }

  listSessionShares(deviceId: string, threadId: string): SessionShareRecord[] {
    const rows = this.db
      .prepare(`
        SELECT s.device_id, s.thread_id, s.user_id, u.username, u.display_name,
               s.permission, s.created_at
        FROM session_shares s
        JOIN users u ON u.id = s.user_id
        WHERE s.device_id = ? AND s.thread_id = ?
        ORDER BY u.display_name COLLATE NOCASE ASC, u.username COLLATE NOCASE ASC
      `)
      .all(deviceId, threadId) as Row[];
    return rows.map((row) => ({
      deviceId: String(row.device_id),
      threadId: String(row.thread_id),
      userId: String(row.user_id),
      username: String(row.username),
      displayName: String(row.display_name),
      permission: String(row.permission) as AccessPermission,
      createdAt: Number(row.created_at),
    }));
  }

  createHandoff(input: {
    id: string;
    sourceUserId: string;
    sourceDeviceId: string;
    sourceThreadId: string;
    sourceSessionName: string | null;
    targetUserId: string;
    note: string;
    bundlePath: string;
    bundleBytes: number;
    bundleSha256: string;
  }): HandoffSummary {
    const sourceUser = this.requireUser(input.sourceUserId);
    const targetUser = this.requireUser(input.targetUserId);
    const sourceDevice = this.db
      .prepare("SELECT name FROM devices WHERE id = ? AND revoked_at IS NULL")
      .get(input.sourceDeviceId) as Row | undefined;
    if (!sourceDevice) throw new Error("Source device not found");
    this.db.prepare(`
      INSERT INTO handoffs (
        id, source_user_id, source_display_name, source_device_id, source_device_name,
        source_thread_id, source_session_name, target_user_id, target_display_name, note,
        status, bundle_path, bundle_bytes, bundle_sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(
      input.id,
      input.sourceUserId,
      sourceUser.displayName,
      input.sourceDeviceId,
      String(sourceDevice.name),
      input.sourceThreadId,
      input.sourceSessionName,
      input.targetUserId,
      targetUser.displayName,
      input.note,
      input.bundlePath,
      input.bundleBytes,
      input.bundleSha256,
      Date.now(),
    );
    this.audit(
      "handoff.created",
      `${input.id}:${input.sourceDeviceId}:${input.sourceThreadId}:${input.targetUserId}`,
      input.sourceUserId,
    );
    return this.getHandoff(input.id)!;
  }

  listHandoffsForUser(userId: string): HandoffSummary[] {
    const rows = this.db.prepare(`
      SELECT * FROM handoffs
      WHERE source_user_id = ? OR target_user_id = ?
      ORDER BY created_at DESC
    `).all(userId, userId) as Row[];
    return rows.map((row) => this.handoffFromRow(row));
  }

  getHandoff(id: string): HandoffSummary | null {
    const row = this.db.prepare("SELECT * FROM handoffs WHERE id = ?").get(id) as Row | undefined;
    return row ? this.handoffFromRow(row) : null;
  }

  getHandoffBundlePath(id: string, targetUserId: string): string | null {
    const row = this.db.prepare(
      "SELECT bundle_path FROM handoffs WHERE id = ? AND target_user_id = ?",
    ).get(id, targetUserId) as Row | undefined;
    return row ? String(row.bundle_path) : null;
  }

  acceptHandoff(id: string, targetUserId: string): HandoffSummary | null {
    const result = this.db.prepare(`
      UPDATE handoffs
      SET status = 'accepted', accepted_at = COALESCE(accepted_at, ?)
      WHERE id = ? AND target_user_id = ? AND status = 'pending'
    `).run(Date.now(), id, targetUserId);
    if (Number(result.changes) === 0) return null;
    this.audit("handoff.accepted", id, targetUserId);
    return this.getHandoff(id);
  }

  completeHandoff(input: {
    id: string;
    targetUserId: string;
    targetDeviceId: string;
    targetThreadId: string;
  }): HandoffSummary | null {
    const device = this.db.prepare(
      "SELECT name FROM devices WHERE id = ? AND revoked_at IS NULL",
    ).get(input.targetDeviceId) as Row | undefined;
    const result = this.db.prepare(`
      UPDATE handoffs
      SET status = 'completed', target_device_id = ?, target_device_name = ?,
          target_thread_id = ?, completed_at = ?, error = NULL
      WHERE id = ? AND target_user_id = ? AND status IN ('pending', 'accepted')
    `).run(
      input.targetDeviceId,
      device ? String(device.name) : null,
      input.targetThreadId,
      Date.now(),
      input.id,
      input.targetUserId,
    );
    if (Number(result.changes) === 0) return null;
    this.audit("handoff.completed", `${input.id}:${input.targetDeviceId}:${input.targetThreadId}`, input.targetUserId);
    return this.getHandoff(input.id);
  }

  declineHandoff(id: string, targetUserId: string): HandoffSummary | null {
    const result = this.db.prepare(`
      UPDATE handoffs SET status = 'declined', completed_at = ?
      WHERE id = ? AND target_user_id = ? AND status IN ('pending', 'accepted')
    `).run(Date.now(), id, targetUserId);
    if (Number(result.changes) === 0) return null;
    this.audit("handoff.declined", id, targetUserId);
    return this.getHandoff(id);
  }

  failHandoff(id: string, targetUserId: string, error: string): HandoffSummary | null {
    const result = this.db.prepare(`
      UPDATE handoffs SET status = 'failed', error = ?, completed_at = ?
      WHERE id = ? AND target_user_id = ? AND status IN ('pending', 'accepted')
    `).run(error.slice(0, 2_000), Date.now(), id, targetUserId);
    if (Number(result.changes) === 0) return null;
    this.audit("handoff.failed", `${id}:${error.slice(0, 500)}`, targetUserId);
    return this.getHandoff(id);
  }

  addEvent(deviceId: string, event: RelayEvent): StoredRelayEvent {
    const receivedAt = Date.now();
    const existing = this.db
      .prepare("SELECT seq, payload FROM events WHERE device_id = ? AND event_id = ?")
      .get(deviceId, event.eventId) as Row | undefined;
    if (existing) {
      return {
        ...(JSON.parse(String(existing.payload)) as RelayEvent),
        deviceId,
        seq: Number(existing.seq),
        receivedAt,
      };
    }

    const result = this.db
      .prepare(`
        INSERT INTO events
          (device_id, thread_id, event_id, kind, payload, event_at, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        deviceId,
        event.threadId,
        event.eventId,
        event.kind,
        JSON.stringify(event),
        event.at,
        receivedAt,
      );
    return {
      ...event,
      deviceId,
      seq: Number(result.lastInsertRowid),
      receivedAt,
    };
  }

  listEvents(
    deviceId: string,
    threadId: string | null,
    afterSeq: number,
    limit: number,
  ): StoredRelayEvent[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = threadId
      ? (this.db
          .prepare(
            "SELECT seq, payload, received_at FROM events WHERE device_id = ? AND thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
          )
          .all(deviceId, threadId, afterSeq, safeLimit) as Row[])
      : (this.db
          .prepare(
            "SELECT seq, payload, received_at FROM events WHERE device_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
          )
          .all(deviceId, afterSeq, safeLimit) as Row[]);
    return rows.map((row) => ({
      ...(JSON.parse(String(row.payload)) as RelayEvent),
      deviceId,
      seq: Number(row.seq),
      receivedAt: Number(row.received_at),
    }));
  }

  latestEventSeq(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events")
      .get() as Row;
    return Number(row.seq || 0);
  }

  listEventsSince(afterSeq: number, limit: number): StoredRelayEvent[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepare(
        "SELECT seq, device_id, payload, received_at FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(afterSeq, safeLimit) as Row[];
    return rows.map((row) => ({
      ...(JSON.parse(String(row.payload)) as RelayEvent),
      deviceId: String(row.device_id),
      seq: Number(row.seq),
      receivedAt: Number(row.received_at),
    }));
  }

  audit(action: string, detail: string, actorUserId?: string | null): void {
    this.db
      .prepare(
        "INSERT INTO audit_log (actor_user_id, action, detail, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(actorUserId || null, action, detail, Date.now());
  }

  cleanup(): void {
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60_000;
    this.db.prepare("DELETE FROM events WHERE event_at < ?").run(cutoff);
    this.db
      .prepare("DELETE FROM pairing_codes WHERE expires_at < ?")
      .run(Date.now() - 24 * 60 * 60_000);
  }

  close(): void {
    this.db.close();
  }

  private requireUser(userId: string): UserRecord {
    const user = this.getUser(userId);
    if (!user) throw new Error(`User not found: ${userId}`);
    return user;
  }

  private handoffFromRow(row: Row): HandoffSummary {
    return {
      id: String(row.id),
      sourceUserId: String(row.source_user_id),
      sourceDisplayName: String(row.source_display_name),
      sourceDeviceId: String(row.source_device_id),
      sourceDeviceName: row.source_device_name == null ? null : String(row.source_device_name),
      sourceThreadId: String(row.source_thread_id),
      sourceSessionName: row.source_session_name == null ? null : String(row.source_session_name),
      targetUserId: String(row.target_user_id),
      targetDisplayName: String(row.target_display_name),
      note: String(row.note),
      status: String(row.status) as HandoffStatus,
      bundleBytes: Number(row.bundle_bytes),
      targetDeviceId: row.target_device_id == null ? null : String(row.target_device_id),
      targetDeviceName: row.target_device_name == null ? null : String(row.target_device_name),
      targetThreadId: row.target_thread_id == null ? null : String(row.target_thread_id),
      error: row.error == null ? null : String(row.error),
      createdAt: Number(row.created_at),
      acceptedAt: row.accepted_at == null ? null : Number(row.accepted_at),
      completedAt: row.completed_at == null ? null : Number(row.completed_at),
    };
  }

  private sessionFromRow(
    row: Row,
    userId?: string,
    isAdmin = false,
  ): SessionSummary {
    const session = JSON.parse(String(row.payload)) as SessionSummary;
    const archivedAt = row.archived_at == null ? null : Number(row.archived_at);
    let permission: AccessPermission | undefined;
    if (userId) {
      if (isAdmin || row.owner_user_id === userId) permission = "control";
      else {
        const actual = stronger(
          (row.session_permission as AccessPermission | null) || null,
          (row.device_permission as AccessPermission | null) || null,
        );
        permission = actual === "owner" ? "control" : actual || undefined;
      }
    }
    return {
      ...session,
      archived: archivedAt !== null,
      archivedAt,
      deviceName: row.device_name == null ? session.deviceName ?? null : String(row.device_name),
      ownerUserId: row.owner_user_id == null ? session.ownerUserId ?? null : String(row.owner_user_id),
      ownerName: row.owner_name == null ? session.ownerName ?? null : String(row.owner_name),
      ...(permission ? { permission } : {}),
    };
  }

  private deviceFromRow(row: Row): DeviceRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      tokenHash: String(row.token_hash),
      ownerUserId: row.owner_user_id == null ? null : String(row.owner_user_id),
      createdAt: Number(row.created_at),
      lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
    };
  }

  private userFromRow(row: Row): UserRecord {
    return {
      ...this.userSummaryFromRow(row),
      passwordHash: String(row.password_hash),
    };
  }

  private userSummaryFromRow(row: Row): UserSummary {
    return {
      id: String(row.id),
      username: String(row.username),
      displayName: String(row.display_name),
      role: String(row.role) as UserRole,
      createdAt: Number(row.created_at),
      disabledAt: row.disabled_at == null ? null : Number(row.disabled_at),
    };
  }
}

export function clientIp(request: FastifyRequest): string {
  return request.ip || request.socket.remoteAddress || "unknown";
}

export function newRequestId(): string {
  return randomUUID();
}
