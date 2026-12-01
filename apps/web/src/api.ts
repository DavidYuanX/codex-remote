import type {
  AccessPermission,
  ConnectorUpdateState,
  HandoffBundle,
  HandoffSummary,
  SessionSummary,
  UserSummary,
} from "@codex-remote/protocol";

export type ApiError = Error & { status?: number };

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const error = new Error(payload.error || `HTTP ${response.status}`) as ApiError;
    error.status = response.status;
    throw error;
  }
  return payload as T;
}

export type CurrentUser = UserSummary;

export async function getMe(): Promise<CurrentUser | null> {
  const result = await api<{ authenticated: boolean; user: CurrentUser | null }>("/api/me");
  return result.authenticated ? result.user : null;
}

export async function login(username: string, password: string): Promise<CurrentUser> {
  const result = await api<{ ok: boolean; user: CurrentUser }>("/api/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  return result.user;
}

export async function logout(): Promise<void> {
  await api("/api/logout", { method: "POST" });
}

export async function createPairing(userId?: string): Promise<{
  code: string;
  expiresAt: number;
  userId: string;
}> {
  return api("/api/pairing", {
    method: "POST",
    body: JSON.stringify(userId ? { userId } : {}),
  });
}

export async function renameDevice(id: string, name: string): Promise<void> {
  await api(`/api/devices/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function revokeDevice(id: string): Promise<void> {
  await api(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function listUsers(): Promise<UserSummary[]> {
  const result = await api<{ users: UserSummary[] }>("/api/users");
  return result.users;
}

export async function listUserDirectory(): Promise<UserSummary[]> {
  const result = await api<{ users: UserSummary[] }>("/api/users/directory");
  return result.users;
}

export async function createUser(input: {
  username: string;
  displayName?: string;
  password: string;
  role: "admin" | "member";
}): Promise<UserSummary> {
  const result = await api<{ user: UserSummary }>("/api/users", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.user;
}

export async function updateUser(
  id: string,
  input: { password?: string; disabled?: boolean },
): Promise<UserSummary> {
  const result = await api<{ user: UserSummary }>(`/api/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return result.user;
}

export type ShareRecord = {
  deviceId?: string;
  threadId?: string;
  userId: string;
  username: string;
  displayName: string;
  permission: AccessPermission;
  createdAt: number;
};

export async function listDeviceShares(deviceId: string): Promise<ShareRecord[]> {
  const result = await api<{ shares: ShareRecord[] }>(
    `/api/devices/${encodeURIComponent(deviceId)}/shares`,
  );
  return result.shares;
}

export async function shareDevice(
  deviceId: string,
  userId: string,
  permission: AccessPermission,
): Promise<ShareRecord> {
  const result = await api<{ share: ShareRecord }>(
    `/api/devices/${encodeURIComponent(deviceId)}/shares`,
    { method: "POST", body: JSON.stringify({ userId, permission }) },
  );
  return result.share;
}

export async function revokeDeviceShare(deviceId: string, userId: string): Promise<void> {
  await api(
    `/api/devices/${encodeURIComponent(deviceId)}/shares/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export async function listSessionShares(
  deviceId: string,
  threadId: string,
): Promise<ShareRecord[]> {
  const result = await api<{ shares: ShareRecord[] }>(
    `/api/sessions/${encodeURIComponent(deviceId)}/${encodeURIComponent(threadId)}/shares`,
  );
  return result.shares;
}

export async function shareSession(
  deviceId: string,
  threadId: string,
  userId: string,
  permission: AccessPermission,
): Promise<ShareRecord> {
  const result = await api<{ share: ShareRecord }>(
    `/api/sessions/${encodeURIComponent(deviceId)}/${encodeURIComponent(threadId)}/shares`,
    { method: "POST", body: JSON.stringify({ userId, permission }) },
  );
  return result.share;
}

export async function revokeSessionShare(
  deviceId: string,
  threadId: string,
  userId: string,
): Promise<void> {
  await api(
    `/api/sessions/${encodeURIComponent(deviceId)}/${encodeURIComponent(threadId)}/shares/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}


export async function createHandoff(input: {
  sourceDeviceId: string;
  threadId: string;
  targetUserId: string;
  note: string;
  bundle: HandoffBundle;
}): Promise<HandoffSummary> {
  const result = await api<{ handoff: HandoffSummary }>("/api/handoffs", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.handoff;
}

export async function listHandoffs(): Promise<{
  incoming: HandoffSummary[];
  outgoing: HandoffSummary[];
}> {
  return api("/api/handoffs");
}

export async function acceptHandoff(id: string): Promise<HandoffSummary> {
  const result = await api<{ handoff: HandoffSummary }>(
    `/api/handoffs/${encodeURIComponent(id)}/accept`,
    { method: "POST" },
  );
  return result.handoff;
}

export async function getHandoffBundle(id: string): Promise<HandoffBundle> {
  return api(`/api/handoffs/${encodeURIComponent(id)}/bundle`);
}

export async function completeHandoff(
  id: string,
  targetDeviceId: string,
  targetThreadId: string,
): Promise<HandoffSummary> {
  const result = await api<{ handoff: HandoffSummary }>(
    `/api/handoffs/${encodeURIComponent(id)}/complete`,
    { method: "POST", body: JSON.stringify({ targetDeviceId, targetThreadId }) },
  );
  return result.handoff;
}

export async function declineHandoff(id: string): Promise<HandoffSummary> {
  const result = await api<{ handoff: HandoffSummary }>(
    `/api/handoffs/${encodeURIComponent(id)}/decline`,
    { method: "POST" },
  );
  return result.handoff;
}

export async function failHandoff(id: string, error: string): Promise<HandoffSummary> {
  const result = await api<{ handoff: HandoffSummary }>(
    `/api/handoffs/${encodeURIComponent(id)}/fail`,
    { method: "POST", body: JSON.stringify({ error }) },
  );
  return result.handoff;
}


export async function listAdminSessions(): Promise<SessionSummary[]> {
  const result = await api<{ sessions: SessionSummary[] }>("/api/admin/sessions");
  return result.sessions;
}

export type ReleaseMode = "control" | "source";

export type ReleaseStatus = {
  mode: ReleaseMode;
  currentVersion: string;
  releaseVersion?: string;
  approved?: {
    version: string;
    channel: "stable" | "beta";
    approvedAt: number;
    approvedBy: string;
  } | null;
  sourceUrl?: string;
  channel?: "stable" | "beta";
  channels?: readonly ["stable", "beta"];
  updateState?: ConnectorUpdateState | null;
};

export type ReleaseQueryResult = {
  sourceUrl: string;
  channel: "stable" | "beta";
  currentVersion: string;
  availableVersion: string | null;
  signatureValid: boolean;
  approvedAt: number | null;
  relayArtifact: {
    version: string;
    platform: string;
    arch: string;
    url: string;
    sha256: string;
  } | null;
  connectorArtifacts: number;
  relayArtifacts: number;
};

export async function getReleaseStatus(): Promise<ReleaseStatus> {
  return api("/api/release/status");
}

export async function approveRelease(input: {
  version: string;
  channel: "stable" | "beta";
}): Promise<void> {
  await api("/api/release/control/approve", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function saveReleaseSource(input: {
  sourceUrl: string;
  channel: "stable" | "beta";
}): Promise<{ sourceUrl: string; channel: "stable" | "beta" }> {
  const result = await api<{ source: { sourceUrl: string; channel: "stable" | "beta" } }>(
    "/api/release/source",
    { method: "PUT", body: JSON.stringify(input) },
  );
  return result.source;
}

export async function upgradeReleaseSource(): Promise<{
  started: boolean;
  fromVersion: string;
  toVersion: string;
}> {
  const result = await api<{
    result: { started: boolean; fromVersion: string; toVersion: string };
  }>("/api/release/source/upgrade", { method: "POST" });
  return result.result;
}

export async function queryReleaseSource(): Promise<ReleaseQueryResult> {
  const result = await api<{ result: ReleaseQueryResult }>("/api/release/source/query", {
    method: "POST",
  });
  return result.result;
}
