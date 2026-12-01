import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  LoaderCircle,
  Monitor,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";
import type { DeviceSummary, SessionSummary, UserSummary } from "@codex-remote/protocol";
import { listAdminSessions, listUserDirectory } from "../api";
import { formatRelative, sessionTitle } from "../utils";

type AdminSessionsViewProps = {
  devices: DeviceSummary[];
  initialDeviceId?: string | null;
  onOpenSession: (session: SessionSummary) => void;
  onBack: () => void;
};

function statusText(session: SessionSummary): string {
  if (session.archived) return "已归档";
  if (session.status?.type === "active") return "运行中";
  if (session.status?.type === "systemError") return "异常";
  return "空闲";
}

export function AdminSessionsView({ devices, initialDeviceId, onOpenSession, onBack }: AdminSessionsViewProps) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [member, setMember] = useState("all");
  const [device, setDevice] = useState(initialDeviceId || "all");
  const [status, setStatus] = useState("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const [nextSessions, directory] = await Promise.all([
        listAdminSessions(),
        listUserDirectory(),
      ]);
      setSessions(nextSessions);
      setUsers(directory);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions.filter((session) => {
      if (member !== "all" && session.ownerUserId !== member) return false;
      if (device !== "all" && session.deviceId !== device) return false;
      if (status === "active" && (session.archived || session.status?.type !== "active")) return false;
      if (status === "idle" && (session.archived || session.status?.type === "active")) return false;
      if (status === "archived" && !session.archived) return false;
      if (!needle) return true;
      return [session.name, session.preview, session.cwd, session.ownerName, session.deviceName]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle));
    });
  }, [device, member, query, sessions, status]);

  return (
    <section className="admin-sessions-view">
      <header className="admin-sessions-head">
        <button className="icon-button" onClick={onBack} title="返回" aria-label="返回">
          <ArrowLeft size={18} />
        </button>
        <div className="admin-sessions-title">
          <div className="automation-eyebrow"><Users size={13} /> MEMBER SESSIONS</div>
          <h1>成员会话管理</h1>
          <p>管理员默认只看自己的会话；全员会话集中在这里筛选和查看。</p>
        </div>
        <button className="button secondary small" onClick={() => void load()} disabled={loading}>
          {loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}
          刷新
        </button>
      </header>

      <div className="admin-sessions-scroll">
        <div className="admin-sessions-summary">
          <div><strong>{sessions.length}</strong><span>全部会话</span></div>
          <div><strong>{sessions.filter((session) => session.status?.type === "active" && !session.archived).length}</strong><span>运行中</span></div>
          <div><strong>{new Set(sessions.map((session) => session.ownerUserId).filter(Boolean)).size}</strong><span>成员数</span></div>
        </div>

        <div className="admin-sessions-toolbar">
          <div className="model-search admin-sessions-search">
            <Search size={15} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索标题、成员、设备或目录"
              aria-label="搜索成员会话"
            />
          </div>
          <select value={member} onChange={(event) => setMember(event.target.value)} aria-label="筛选成员">
            <option value="all">全部成员</option>
            {users.map((user) => <option key={user.id} value={user.id}>{user.displayName}</option>)}
          </select>
          <select value={device} onChange={(event) => setDevice(event.target.value)} aria-label="筛选设备">
            <option value="all">全部设备</option>
            {devices.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
          <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="筛选状态">
            <option value="all">全部状态</option>
            <option value="active">运行中</option>
            <option value="idle">空闲</option>
            <option value="archived">已归档</option>
          </select>
        </div>

        {error ? <div className="error-banner">{error}</div> : null}
        {loading && sessions.length === 0 ? (
          <div className="admin-sessions-empty"><LoaderCircle size={18} className="spin" /> 正在读取成员会话…</div>
        ) : visible.length === 0 ? (
          <div className="admin-sessions-empty">没有匹配的会话。</div>
        ) : (
          <div className="admin-session-list">
            {visible.map((session) => (
              <button
                type="button"
                className="admin-session-row"
                key={`${session.deviceId}:${session.threadId}`}
                onClick={() => onOpenSession(session)}
              >
                <span className={session.status?.type === "active" && !session.archived ? "status-dot online" : "status-dot"} />
                <span className="admin-session-main">
                  <strong>{sessionTitle(session)}</strong>
                  <small>{session.preview || "无预览"}</small>
                  <span className="admin-session-meta">
                    <span><Users size={11} /> {session.ownerName || session.ownerUserId || "未知成员"}</span>
                    <span><Monitor size={11} /> {session.deviceName || session.deviceId}</span>
                    <span><Activity size={11} /> {statusText(session)}</span>
                  </span>
                </span>
                <span className="admin-session-time">
                  {formatRelative(session.updatedAt)}
                  <code>{session.threadId.slice(0, 12)}</code>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
