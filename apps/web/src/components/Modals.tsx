import { useEffect, useState } from "react";
import {
  Bell,
  Check,
  Eye,
  KeyRound,
  Laptop,
  LoaderCircle,
  LogOut,
  Pencil,
  Plus,
  Share2,
  Shield,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import type {
  AccessPermission,
  ConnectorUpdateState,
  DeviceSummary,
  SessionSummary,
  UserSummary,
} from "@codex-remote/protocol";
import {
  createPairing,
  createUser,
  listDeviceShares,
  listSessionShares,
  listUserDirectory,
  listUsers,
  login,
  renameDevice,
  revokeDevice,
  revokeDeviceShare,
  shareDevice,
  shareSession,
  updateUser,
  type CurrentUser,
  type ShareRecord,
  revokeSessionShare,
} from "../api";
import { classNames, formatRelative } from "../utils";
import { CopyButton } from "./CopyButton";
import type { NotificationPermissionState } from "../notifications";

function updateStateFeedback(
  state: ConnectorUpdateState | null | undefined,
): { tone: "progress" | "success" | "error"; message: string } | null {
  if (!state || Date.now() - state.updatedAt > 6 * 60 * 60_000) return null;
  const tone =
    state.status === "failed" || state.status === "rolled-back"
      ? "error"
      : state.status === "healthy"
        ? "success"
        : "progress";
  const statusLabels: Record<ConnectorUpdateState["status"], string> = {
    downloading: "下载升级包",
    verifying: "校验升级包",
    preflight: "预检新版本",
    activating: "切换版本",
    "waiting-health": "等待 Connector 重连",
    healthy: "升级完成",
    failed: "升级失败",
    "rolled-back": "已回滚",
  };
  const fallback =
    state.status === "healthy"
      ? `Connector ${state.toVersion || ""} 已更新并通过健康检查`
      : state.status === "rolled-back"
        ? `升级失败，已回滚到 ${state.fromVersion || "上一版本"}`
        : `Connector 升级：${statusLabels[state.status]}`;
  return {
    tone,
    message: state.error ? `${state.message || fallback}：${state.error}` : state.message || fallback,
  };
}

export function Modal({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="modal-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="modal-card" role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal-head">
          <div>
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button className="icon-button" onClick={onClose} title="关闭">
            <X size={19} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

export function LoginScreen({ onLogin }: { onLogin: (user: CurrentUser) => void }) {
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!username || !password || busy) return;
    setBusy(true);
    setError("");
    try {
      onLogin(await login(username, password));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-page">
      <div className="login-orbit orbit-one" />
      <div className="login-orbit orbit-two" />
      <form className="login-card" onSubmit={submit}>
        <div className="brand-mark large"><KeyRound size={25} /></div>
        <div className="eyebrow">Codex Remote</div>
        <h1>回到你的工作机</h1>
        <p className="login-copy">使用 Relay 分配的账号登录，查看并继续你有权限访问的 Codex 会话。</p>
        <label className="field">
          <span>用户名</span>
          <input
            autoFocus
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="admin"
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="输入密码"
          />
        </label>
        {error ? <div className="error-banner">{error}</div> : null}
        <button className="button primary wide" disabled={!username || !password || busy}>
          {busy ? <LoaderCircle size={17} className="spin" /> : <KeyRound size={17} />}
          登录
        </button>
        <div className="login-hint">管理员可以创建成员账号；每个账号只能看到自己的设备。</div>
      </form>
    </div>
  );
}

export function SettingsModal({
  user,
  devices,
  notificationState,
  onEnableNotifications,
  onUpdateDevice,
  onClose,
  onLogout,
}: {
  user: CurrentUser;
  devices: DeviceSummary[];
  notificationState: NotificationPermissionState;
  onEnableNotifications: () => void;
  onUpdateDevice: (deviceId: string) => Promise<void>;
  onClose: () => void;
  onLogout: () => void;
}) {
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null);
  const [directory, setDirectory] = useState<UserSummary[]>([]);
  const [members, setMembers] = useState<UserSummary[]>([]);
  const [deviceShares, setDeviceShares] = useState<Record<string, ShareRecord[]>>({});
  const [pairingTarget, setPairingTarget] = useState(user.id);
  const [shareTarget, setShareTarget] = useState<Record<string, string>>({});
  const [sharePermission, setSharePermission] = useState<Record<string, AccessPermission>>({});
  const [newUsername, setNewUsername] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");
  const [busy, setBusy] = useState(false);
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null);
  const [deviceNameDraft, setDeviceNameDraft] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [manualUpdateDeviceId, setManualUpdateDeviceId] = useState<string | null>(null);
  const [deviceUpdateFeedback, setDeviceUpdateFeedback] = useState<
    Record<string, { tone: "progress" | "success" | "error"; message: string }>
  >({});
  const [error, setError] = useState("");
  const canRequestNotifications =
    notificationState === "default" || notificationState === "error";
  const notificationAction =
    notificationState === "granted"
      ? "已启用"
      : notificationState === "denied"
        ? "已阻止"
        : notificationState === "insecure"
          ? "需 HTTPS"
          : notificationState === "unsupported"
            ? "不支持"
            : notificationState === "error"
              ? "重试"
              : "启用";
  const notificationCopy =
    notificationState === "granted"
      ? "已启用。页面在后台时会提示审批与任务完成。"
      : notificationState === "denied"
        ? "通知已被浏览器阻止。请在浏览器的站点设置中重新允许；iPhone 需先安装到主屏幕。"
        : notificationState === "insecure"
          ? "当前通过 HTTP 访问，浏览器不会开放通知权限。请改用 HTTPS 地址。"
          : notificationState === "unsupported"
            ? "当前浏览器不支持通知。"
            : notificationState === "error"
              ? "无法请求通知权限，请检查浏览器设置后重试。"
              : "页面不在前台时提示审批和任务完成。";

  useEffect(() => {
    void Promise.all([
      listUserDirectory(),
      user.role === "admin" ? listUsers() : Promise.resolve([]),
    ])
      .then(([activeUsers, allUsers]) => {
        setDirectory(activeUsers);
        setMembers(allUsers);
      })
      .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)));
  }, [user.role]);

  useEffect(() => {
    if (!pairingTarget || directory.some((entry) => entry.id === pairingTarget)) return;
    setPairingTarget(user.id);
  }, [directory, pairingTarget, user.id]);

  useEffect(() => {
    const owned = devices.filter((device) => device.permission === "owner");
    void Promise.all(
      owned.map(async (device) => [device.id, await listDeviceShares(device.id)] as const),
    )
      .then((entries) => setDeviceShares(Object.fromEntries(entries)))
      .catch(() => {
        // The device list remains usable even if a share lookup fails.
      });
  }, [devices]);

  async function pair() {
    setBusy(true);
    setError("");
    try {
      setPairing(await createPairing(user.role === "admin" ? pairingTarget : undefined));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function share(device: DeviceSummary) {
    const target = shareTarget[device.id];
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      await shareDevice(device.id, target, sharePermission[device.id] || "view");
      const shares = await listDeviceShares(device.id);
      setDeviceShares((current) => ({
        ...current,
        [device.id]: shares,
      }));
      setShareTarget((current) => ({ ...current, [device.id]: "" }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function unshare(device: DeviceSummary, targetUserId: string) {
    setError("");
    try {
      await revokeDeviceShare(device.id, targetUserId);
      const shares = await listDeviceShares(device.id);
      setDeviceShares((current) => ({
        ...current,
        [device.id]: shares,
      }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  async function addMember(event: React.FormEvent) {
    event.preventDefault();
    if (!newUsername || !newPassword || busy) return;
    setBusy(true);
    setError("");
    try {
      await createUser({
        username: newUsername,
        displayName: newDisplayName || newUsername,
        password: newPassword,
        role: newRole,
      });
      setDirectory(await listUserDirectory());
      setMembers(await listUsers());
      setNewUsername("");
      setNewDisplayName("");
      setNewPassword("");
      setNewRole("member");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function toggleMember(member: UserSummary) {
    setError("");
    try {
      await updateUser(member.id, { disabled: !member.disabledAt });
      setDirectory(await listUserDirectory());
      setMembers(await listUsers());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  async function updateDevice(device: DeviceSummary): Promise<void> {
    if (!device.connectorCanSelfUpdate) {
      setManualUpdateDeviceId((current) => current === device.id ? null : device.id);
      return;
    }
    setManualUpdateDeviceId(null);
    setDeviceUpdateFeedback((current) => ({
      ...current,
      [device.id]: { tone: "progress", message: "正在请求 Connector 开始升级…" },
    }));
    try {
      await onUpdateDevice(device.id);
      setDeviceUpdateFeedback((current) => ({
        ...current,
        [device.id]: {
          tone: "success",
          message: "升级已启动，设备重连后会自动刷新版本。",
        },
      }));
    } catch (failure) {
      setDeviceUpdateFeedback((current) => ({
        ...current,
        [device.id]: {
          tone: "error",
          message: `升级失败：${failure instanceof Error ? failure.message : String(failure)}`,
        },
      }));
    }
  }

  function startDeviceRename(device: DeviceSummary): void {
    setRenamingDeviceId(device.id);
    setDeviceNameDraft(device.name);
    setError("");
  }

  function cancelDeviceRename(): void {
    setRenamingDeviceId(null);
    setDeviceNameDraft("");
  }

  async function saveDeviceName(device: DeviceSummary): Promise<void> {
    const name = deviceNameDraft.trim();
    if (!name || renamingBusy) return;
    setRenamingBusy(true);
    setError("");
    try {
      await renameDevice(device.id, name);
      setRenamingDeviceId(null);
      setDeviceNameDraft("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRenamingBusy(false);
    }
  }

  async function removeDevice(device: DeviceSummary) {
    if (!window.confirm(`撤销设备“${device.name}”？该 Connector 会立即断开。`)) return;
    setError("");
    try {
      await revokeDevice(device.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  const installerOrigin = window.location.origin;
  const macInstallCommand = pairing
    ? `curl -fsSL ${installerOrigin}/install/connector.sh | bash -s -- --server ${installerOrigin} --code ${pairing.code}`
    : "";
  const windowsInstallCommand = pairing
    ? `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing '${installerOrigin}/install/connector.ps1').Content)) -Server '${installerOrigin}' -Code '${pairing.code}'"`
    : "";

  return (
    <Modal
      title="团队与设备"
      subtitle={`当前账号：${user.displayName} · ${user.role === "admin" ? "管理员" : "成员"}`}
      onClose={onClose}
    >
      <div className="modal-body form-stack">
        <div className="settings-row">
          <div>
            <h3>浏览器通知</h3>
            <p>{notificationCopy}</p>
          </div>
          <button
            className="button secondary small"
            disabled={!canRequestNotifications}
            onClick={onEnableNotifications}
          >
            <Bell size={15} />
            {notificationAction}
          </button>
        </div>

        <div className="section-head">
          <h3>已配对设备</h3>
          <div className="inline-controls">
            {user.role === "admin" ? (
              <select
                value={pairingTarget}
                onChange={(event) => setPairingTarget(event.target.value)}
                aria-label="配对给成员"
              >
                {directory.map((member) => (
                  <option key={member.id} value={member.id}>{member.displayName}</option>
                ))}
              </select>
            ) : null}
            <button className="button secondary small" onClick={() => void pair()} disabled={busy}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <Plus size={15} />}
              添加设备
            </button>
          </div>
        </div>

        <div className="device-list">
          {devices.map((device) => {
            const feedback = updateStateFeedback(device.connectorUpdateState) || deviceUpdateFeedback[device.id];
            return (
            <div className="device-row" key={device.id}>
              <span className={device.online ? "status-dot online" : "status-dot"} />
              <Laptop size={18} />
              <div className="device-info">
                {renamingDeviceId === device.id ? (
                  <form
                    className="device-rename-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveDeviceName(device);
                    }}
                  >
                    <input
                      autoFocus
                      value={deviceNameDraft}
                      maxLength={100}
                      onChange={(event) => setDeviceNameDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") cancelDeviceRename();
                      }}
                      aria-label={`修改 ${device.name} 的名称`}
                    />
                    <button
                      type="submit"
                      className="icon-button"
                      disabled={!deviceNameDraft.trim() || renamingBusy}
                      title="保存名称"
                      aria-label="保存设备名称"
                    >
                      {renamingBusy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={cancelDeviceRename}
                      title="取消"
                      aria-label="取消修改设备名称"
                    >
                      <X size={15} />
                    </button>
                  </form>
                ) : (
                  <div className="device-name-line">
                    <strong>{device.name}</strong>
                    {device.permission === "owner" || user.role === "admin" ? (
                      <button
                        type="button"
                        className="device-rename-action"
                        onClick={() => startDeviceRename(device)}
                        title="修改设备名称"
                        aria-label={`修改 ${device.name} 的名称`}
                      >
                        <Pencil size={12} />
                      </button>
                    ) : null}
                  </div>
                )}
                <span>
                  {device.online ? "在线" : "离线"}
                  {device.connectorVersion ? ` · v${device.connectorVersion}` : ""}
                  {device.connectorUpdating ? " · 更新中…" : ""}
                  {device.permission === "owner"
                    ? " · 我的设备"
                    : device.ownerName
                      ? ` · ${device.ownerName} 共享`
                      : ""}
                  {device.lastSeenAt ? ` · ${formatRelative(device.lastSeenAt / 1000)}` : ""}
                </span>
                {feedback ? (
                  <span
                    className={`device-update-feedback is-${feedback.tone}`}
                    role="status"
                  >
                    {feedback.message}
                  </span>
                ) : null}
                {manualUpdateDeviceId === device.id ? (
                  <span className="device-update-guidance">
                    {device.connectorInstallMode === "source"
                      ? "当前 Connector 为源码部署，请在对应机器按源码部署流程更新。"
                      : "当前安装方式不支持在线升级，请在对应机器重新运行最新版一键安装命令。升级后设备会自动恢复连接，设备 ID 和工作区不会丢失。"}
                  </span>
                ) : null}
              </div>
              {device.connectorUpdating ||
              feedback?.tone === "progress" ? (
                <button className="button secondary small device-update-action" disabled>
                  <LoaderCircle size={14} className="spin" />
                  更新中
                </button>
              ) : device.connectorUpdateAvailable ? (
                <button
                  className={classNames(
                    "button small device-update-action",
                    device.connectorCanSelfUpdate ? "primary" : "secondary",
                  )}
                  onClick={() => void updateDevice(device)}
                  disabled={!device.online}
                  title={
                    device.connectorCanSelfUpdate
                      ? `升级到 v${device.connectorLatestVersion || "最新版本"}`
                      : "查看此设备的手动升级方式"
                  }
                >
                  {device.connectorCanSelfUpdate ? "有更新" : "需手动升级"}
                </button>
              ) : null}
              {device.permission === "owner" || user.role === "admin" ? (
                <button className="icon-button danger" onClick={() => void removeDevice(device)} title="撤销设备">
                  <Trash2 size={17} />
                </button>
              ) : null}
              {device.permission === "owner" ? (
                <div className="share-controls">
                  <select
                    value={shareTarget[device.id] || ""}
                    onChange={(event) =>
                      setShareTarget((current) => ({ ...current, [device.id]: event.target.value }))
                    }
                    aria-label={`共享 ${device.name}`}
                  >
                    <option value="">共享给…</option>
                    {directory
                      .filter((member) => member.id !== device.ownerUserId)
                      .map((member) => (
                        <option key={member.id} value={member.id}>{member.displayName}</option>
                      ))}
                  </select>
                  <select
                    value={sharePermission[device.id] || "view"}
                    onChange={(event) =>
                      setSharePermission((current) => ({
                        ...current,
                        [device.id]: event.target.value as AccessPermission,
                      }))
                    }
                    aria-label="共享权限"
                  >
                    <option value="view">只读</option>
                    <option value="control">可控制</option>
                  </select>
                  <button
                    className="button secondary small"
                    onClick={() => void share(device)}
                    disabled={!shareTarget[device.id] || busy}
                  >
                    <Share2 size={14} /> 共享
                  </button>
                  {(deviceShares[device.id] || []).map((entry) => (
                    <span className="share-chip" key={entry.userId}>
                      {entry.displayName} · {entry.permission === "control" ? "控制" : "只读"}
                      <button type="button" onClick={() => void unshare(device, entry.userId)} aria-label="取消共享">
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            );
          })}
          {devices.length === 0 ? (
            <div className="empty-inline">还没有设备。生成配对码后，在工作机运行 Connector。</div>
          ) : null}
        </div>

        {pairing ? (
          <div className="pairing-box">
            <div className="eyebrow">一次性配对码</div>
            <div className="pairing-code">{pairing.code}</div>
            <p>macOS：</p>
            <div className="command-copy">
              <code>{macInstallCommand}</code>
              <CopyButton text={macInstallCommand} />
            </div>
            <p>Windows PowerShell：</p>
            <div className="command-copy">
              <code>{windowsInstallCommand}</code>
              <CopyButton text={windowsInstallCommand} />
            </div>
            <div className="muted">一键安装会自动下载、构建和配对；macOS 注册 LaunchAgent，Windows 注册当前用户登录启动。配对码 10 分钟内有效，只能使用一次。</div>
          </div>
        ) : null}

        {error ? <div className="error-banner">{error}</div> : null}

        {user.role === "admin" ? (
          <div className="settings-section">
            <div className="section-head">
              <h3>成员</h3>
              <span className="muted">{members.filter((member) => !member.disabledAt).length} 个可用账号</span>
            </div>
            <form className="member-create-form" onSubmit={addMember}>
              <input
                value={newUsername}
                onChange={(event) => setNewUsername(event.target.value)}
                placeholder="用户名"
                aria-label="新成员用户名"
              />
              <input
                value={newDisplayName}
                onChange={(event) => setNewDisplayName(event.target.value)}
                placeholder="显示名"
                aria-label="新成员显示名"
              />
              <input
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                placeholder="初始密码（至少 8 位）"
                aria-label="新成员密码"
              />
              <select
                value={newRole}
                onChange={(event) => setNewRole(event.target.value as "member" | "admin")}
                aria-label="新成员角色"
              >
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
              <button className="button secondary small" disabled={busy || !newUsername || !newPassword}>
                <UserPlus size={15} /> 创建
              </button>
            </form>
            <div className="member-list">
              {members.map((member) => (
                <div className="member-row" key={member.id}>
                  {member.role === "admin" ? <Shield size={16} /> : <Eye size={16} />}
                  <div className="device-info">
                    <strong>{member.displayName}</strong>
                    <span>@{member.username} · {member.role === "admin" ? "管理员" : "成员"}</span>
                  </div>
                  {member.id !== user.id ? (
                    <button className="button ghost small" onClick={() => void toggleMember(member)}>
                      {member.disabledAt ? "启用" : "停用"}
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="settings-help">
          在仓库根目录运行以上命令。若已通过 pnpm 全局安装 Connector，也可直接使用
          <code>codex-remote-connector</code>。
        </div>

        <div className="modal-actions spaced">
          <button className="button ghost danger" onClick={onLogout}>
            <LogOut size={16} /> 退出登录
          </button>
          <button className="button secondary" onClick={onClose}>完成</button>
        </div>
      </div>
    </Modal>
  );
}

export function SessionShareModal({
  deviceId,
  threadId,
  session,
  onClose,
}: {
  deviceId: string;
  threadId: string;
  session: SessionSummary;
  onClose: () => void;
}) {
  const [directory, setDirectory] = useState<UserSummary[]>([]);
  const [shares, setShares] = useState<ShareRecord[]>([]);
  const [target, setTarget] = useState("");
  const [permission, setPermission] = useState<AccessPermission>("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void Promise.all([listUserDirectory(), listSessionShares(deviceId, threadId)])
      .then(([users, currentShares]) => {
        setDirectory(users);
        setShares(currentShares);
      })
      .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)));
  }, [deviceId, threadId]);

  async function addShare() {
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      await shareSession(deviceId, threadId, target, permission);
      setShares(await listSessionShares(deviceId, threadId));
      setTarget("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function removeShare(userId: string) {
    setError("");
    try {
      await revokeSessionShare(deviceId, threadId, userId);
      setShares(await listSessionShares(deviceId, threadId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  return (
    <Modal
      title="共享会话"
      subtitle="被共享成员只会在自己的会话列表里看到这一条会话。"
      onClose={onClose}
    >
      <div className="modal-body form-stack">
        <div className="settings-help">
          会话：<strong>{session.name || session.preview || threadId}</strong>
          <br />
          “只读”可以查看历史和运行输出；“可控制”还可以发消息、审批和打开终端。
        </div>

        <div className="share-create-row">
          <select value={target} onChange={(event) => setTarget(event.target.value)} aria-label="选择成员">
            <option value="">选择成员…</option>
            {directory
              .filter(
                (member) =>
                  member.id !== session.ownerUserId &&
                  !shares.some((share) => share.userId === member.id),
              )
              .map((member) => (
                <option key={member.id} value={member.id}>{member.displayName}</option>
              ))}
          </select>
          <select
            value={permission}
            onChange={(event) => setPermission(event.target.value as AccessPermission)}
            aria-label="会话权限"
          >
            <option value="view">只读</option>
            <option value="control">可控制</option>
          </select>
          <button className="button secondary small" onClick={() => void addShare()} disabled={!target || busy}>
            <Share2 size={14} /> 共享
          </button>
        </div>

        <div className="device-list">
          {shares.map((share) => (
            <div className="device-row" key={share.userId}>
              <Eye size={16} />
              <div className="device-info">
                <strong>{share.displayName}</strong>
                <span>@{share.username} · {share.permission === "control" ? "可控制" : "只读"}</span>
              </div>
              <button className="icon-button danger" onClick={() => void removeShare(share.userId)} title="取消共享">
                <Trash2 size={16} />
              </button>
            </div>
          ))}
          {shares.length === 0 ? <div className="empty-inline">还没有共享给其他成员。</div> : null}
        </div>
        {error ? <div className="error-banner">{error}</div> : null}
        <div className="modal-actions">
          <button className="button secondary" onClick={onClose}>完成</button>
        </div>
      </div>
    </Modal>
  );
}
