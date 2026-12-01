import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  FlaskConical,
  Laptop,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import type { DeviceSummary, SessionSummary } from "@codex-remote/protocol";
import { readPreferredDeviceId, writePreferredDeviceId } from "../devicePreferences";
import { classNames, formatRelative, sessionTitle, shortPath } from "../utils";

export type InstalledPluginEntry = {
  id: string;
  name: string;
  description: string;
};

type SessionListProps = {
  orderScope: string;
  sessions: SessionSummary[];
  devices: DeviceSummary[];
  devicePlugins: Record<string, InstalledPluginEntry[]>;
  selectedKey: string | null;
  relayStatus: "connecting" | "open" | "offline";
  refreshing: boolean;
  onSelect: (session: SessionSummary) => void;
  onNew: () => void;
  onRefresh: () => void;
  onArchive: (session: SessionSummary) => void;
  onOpenArchive: () => void;
  onOpenSettings: () => void;
  onOpenTools: () => void;
  onOpenAdminSessions: (deviceId?: string) => void;
  onOpenDevicePlugin: (deviceId: string, pluginId: string) => void;
  onOpenDevicePluginPicker: (deviceId: string) => void;
  showDevices: boolean;
};

const SESSION_ORDER_PREFIX = "codex-remote:session-order:v1:";

function sessionKey(session: SessionSummary): string {
  return `${session.deviceId}:${session.threadId}`;
}

function readSessionOrder(scope: string): string[] {
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(`${SESSION_ORDER_PREFIX}${scope}`) || "[]",
    ) as unknown;
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((entry): entry is string => typeof entry === "string"))]
      : [];
  } catch {
    return [];
  }
}

function writeSessionOrder(scope: string, order: string[]): void {
  try {
    window.localStorage.setItem(`${SESSION_ORDER_PREFIX}${scope}`, JSON.stringify(order));
  } catch {
    // Session ordering is a UI preference; persistence is best-effort.
  }
}

function mergeSessionOrder(sessions: SessionSummary[], order: string[]): SessionSummary[] {
  if (order.length === 0) return sessions;
  const byKey = new Map(sessions.map((session) => [sessionKey(session), session]));
  const known = order.flatMap((key) => {
    const session = byKey.get(key);
    return session ? [session] : [];
  });
  const knownKeys = new Set(known.map(sessionKey));
  return [...sessions.filter((session) => !knownKeys.has(sessionKey(session))), ...known];
}

function moveSessionKey(
  order: string[],
  sourceKey: string,
  targetKey: string,
  placeAfter: boolean,
): string[] {
  const next = order.filter((key) => key !== sourceKey);
  const targetIndex = next.indexOf(targetKey);
  if (targetIndex < 0) return order;
  next.splice(targetIndex + (placeAfter ? 1 : 0), 0, sourceKey);
  return next;
}

export function SessionList({
  orderScope,
  sessions,
  devices,
  devicePlugins,
  selectedKey,
  relayStatus,
  refreshing,
  onSelect,
  onNew,
  onRefresh,
  onArchive,
  onOpenArchive,
  onOpenSettings,
  onOpenTools,
  onOpenAdminSessions,
  onOpenDevicePlugin,
  onOpenDevicePluginPicker,
  showDevices,
}: SessionListProps) {
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [deviceFilter, setDeviceFilter] = useState<string | null>(null);
  const [manualOrder, setManualOrder] = useState<string[]>(() => readSessionOrder(orderScope));
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);
  const dragEndedAtRef = useRef(0);

  useEffect(() => {
    setManualOrder(readSessionOrder(orderScope));
    setDraggedKey(null);
    setDropTarget(null);
  }, [orderScope]);

  useEffect(() => {
    setDeviceFilter((current) => {
      if (current && devices.some((device) => device.id === current)) return current;
      const preferred = readPreferredDeviceId(orderScope);
      if (preferred && devices.some((device) => device.id === preferred)) return preferred;
      return devices[0]?.id || null;
    });
  }, [devices, orderScope]);

  useEffect(() => {
    if (deviceFilter) writePreferredDeviceId(orderScope, deviceFilter);
  }, [deviceFilter, orderScope]);

  const deviceMap = useMemo(
    () => new Map(devices.map((device) => [device.id, device])),
    [devices],
  );
  const activeSessions = useMemo(
    () => sessions.filter(
      (session) => !session.archived && (!deviceFilter || session.deviceId === deviceFilter),
    ),
    [deviceFilter, sessions],
  );
  const archivedCount = sessions.filter((session) => session.archived).length;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = !needle
      ? activeSessions
      : activeSessions.filter((session) =>
          [session.name, session.preview, session.cwd, session.model]
            .filter(Boolean)
            .some((value) => String(value).toLowerCase().includes(needle)),
        );
    const sorted = [...matches].sort((left, right) => {
      const leftActive = left.status?.type === "active" ? 1 : 0;
      const rightActive = right.status?.type === "active" ? 1 : 0;
      if (leftActive !== rightActive) return rightActive - leftActive;
      return right.updatedAt - left.updatedAt;
    });
    return mergeSessionOrder(sorted, manualOrder);
  }, [activeSessions, manualOrder, query]);
  const { visible, hiddenCount } = useMemo(() => {
    if (showAll || filtered.length <= 50) return { visible: filtered, hiddenCount: 0 };
    const capped = filtered.slice(0, 50);
    const selected = selectedKey
      ? filtered.find((session) => `${session.deviceId}:${session.threadId}` === selectedKey)
      : null;
    if (selected && !capped.includes(selected)) capped.push(selected);
    return { visible: capped, hiddenCount: filtered.length - capped.length };
  }, [filtered, selectedKey, showAll]);
  const onlineDevices = devices.filter((device) => device.online);
  const currentDeviceId = deviceFilter || devices[0]?.id || null;
  const currentDevicePlugins = currentDeviceId ? devicePlugins[currentDeviceId] || [] : [];
  const singleDevicePlugin = currentDevicePlugins.length === 1 ? currentDevicePlugins[0] : null;

  function chooseDeviceFilter(nextDeviceId: string): void {
    setDeviceFilter(nextDeviceId);
    writePreferredDeviceId(orderScope, nextDeviceId);
  }

  function closeSessionSearch(): void {
    setQuery("");
    setSearchOpen(false);
  }

  function openDevicePluginShortcut(): void {
    if (!currentDeviceId || currentDevicePlugins.length === 0) return;
    if (singleDevicePlugin) {
      onOpenDevicePlugin(currentDeviceId, singleDevicePlugin.id);
      return;
    }
    onOpenDevicePluginPicker(currentDeviceId);
  }

  function reorderSessions(sourceKey: string, targetKey: string, placeAfter: boolean): void {
    if (query.trim() || sourceKey === targetKey) return;
    const next = moveSessionKey(
      filtered.map((session) => sessionKey(session)),
      sourceKey,
      targetKey,
      placeAfter,
    );
    setManualOrder(next);
    writeSessionOrder(orderScope, next);
  }

  function clearDragState(): void {
    setDraggedKey(null);
    setDropTarget(null);
    dragEndedAtRef.current = Date.now();
  }

  return (
    <aside className="session-sidebar">
      <header className="sidebar-brand-row">
        <div className="brand">
          <span className="brand-mark"><Sparkles size={17} /></span>
          <span>Codex Remote</span>
        </div>
        <div className="sidebar-brand-actions">
          <button
            type="button"
            className="icon-button sidebar-tools-button"
            onClick={onOpenTools}
            title="系统功能"
            aria-label="打开系统功能"
          >
            <Wrench size={17} />
          </button>
        </div>
      </header>

      {showDevices ? (
        <>
          <div className="sidebar-section-label">
            <span>设备</span>
            <span className="device-section-actions">
              <button className="device-sessions-link" onClick={() => onOpenAdminSessions()}>
                成员会话
              </button>
              <button className="section-action" onClick={onOpenSettings} title="添加设备">
                <Plus size={14} />
              </button>
            </span>
          </div>
          <div className="device-control-row">
            <div className="device-strip">
              {devices.length === 0 ? (
                <button className="device-chip offline" onClick={onOpenSettings}>
                  <WifiOff size={14} /> 尚未配对设备
                </button>
              ) : (
                <label className="device-filter-control">
                  <Laptop size={14} />
                  <select
                    value={deviceFilter || devices[0]?.id || ""}
                    onChange={(event) => chooseDeviceFilter(event.target.value)}
                    aria-label="选择默认设备并筛选会话"
                    title="切换后同时设为默认设备"
                  >
                    {devices.map((device) => (
                      <option key={device.id} value={device.id}>
                        {device.name}
                        {device.online ? "" : "（离线）"}
                        {device.connectorUpdating
                          ? " · 更新中…"
                          : device.connectorUpdateAvailable
                            ? " · 有更新"
                            : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {currentDevicePlugins.length > 0 && currentDeviceId ? (
              <button
                type="button"
                className="device-plugin-button"
                onClick={openDevicePluginShortcut}
                title={
                  singleDevicePlugin
                    ? `打开 ${singleDevicePlugin.name}`
                    : `查看当前设备全部 ${currentDevicePlugins.length} 个插件`
                }
              >
                <FlaskConical size={13} />
                <span>插件</span>
                {currentDevicePlugins.length > 1 ? <em>{currentDevicePlugins.length}</em> : null}
              </button>
            ) : null}
          </div>
        </>
      ) : null}

      <div
        className={classNames(
          "sidebar-section-label sessions-label",
          searchOpen && "is-searching",
        )}
      >
        {searchOpen ? (
          <>
            <div className="session-search-inline" role="search">
              <Search size={14} />
              <input
                autoFocus
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") closeSessionSearch();
                }}
                placeholder="搜索会话"
                aria-label="搜索会话"
              />
              {query ? (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => setQuery("")}
                  title="清空搜索"
                  aria-label="清空搜索"
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
            <button
              type="button"
              className="session-search-cancel"
              onClick={closeSessionSearch}
            >
              取消
            </button>
          </>
        ) : (
          <>
            <span>最近会话</span>
            <span className="sessions-label-actions">
              {!showDevices && currentDevicePlugins.length > 0 && currentDeviceId ? (
                <button
                  type="button"
                  className="sessions-plugin-button"
                  onClick={openDevicePluginShortcut}
                  title={
                    singleDevicePlugin
                      ? `打开 ${singleDevicePlugin.name}`
                      : `查看当前设备全部 ${currentDevicePlugins.length} 个插件`
                  }
                >
                  <FlaskConical size={12} />
                  <span>插件</span>
                  {currentDevicePlugins.length > 1 ? <em>{currentDevicePlugins.length}</em> : null}
                </button>
              ) : null}
              <button
                type="button"
                className="section-action"
                onClick={() => setSearchOpen(true)}
                title="搜索会话"
                aria-label="搜索会话"
              >
                <Search size={14} />
              </button>
              <button
                type="button"
                className="sessions-new-task"
                onClick={() => {
                  closeSessionSearch();
                  onNew();
                }}
                title="新建任务"
              >
                <Plus size={12} />
                <span>新建任务</span>
              </button>
              <span className="section-count">{filtered.length}</span>
              <button
                type="button"
                className={classNames("section-action", archivedCount > 0 && "has-items")}
                onClick={onOpenArchive}
                title={archivedCount > 0 ? `会话归档（${archivedCount}）` : "会话归档"}
                aria-label="打开会话归档"
              >
                <Archive size={14} />
              </button>
            </span>
          </>
        )}
      </div>

      <div className="session-scroll">
        {visible.map((session) => {
          const key = sessionKey(session);
          const device = deviceMap.get(session.deviceId);
          const active = session.status?.type === "active";
          const dropHere = dropTarget?.key === key ? dropTarget.after : null;
          return (
            <div
              className={classNames(
                "session-row-wrap",
                draggedKey === key && "is-dragging",
                dropHere === false && "drop-before",
                dropHere === true && "drop-after",
              )}
              key={key}
              draggable={!query.trim()}
              onDragStart={(event) => {
                if (query.trim()) {
                  event.preventDefault();
                  return;
                }
                setDraggedKey(key);
                setDropTarget(null);
                dragEndedAtRef.current = 0;
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", key);
              }}
              onDragOver={(event) => {
                if (!draggedKey || draggedKey === key || query.trim()) return;
                event.preventDefault();
                const bounds = event.currentTarget.getBoundingClientRect();
                setDropTarget({ key, after: event.clientY > bounds.top + bounds.height / 2 });
                event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => {
                event.preventDefault();
                const sourceKey = draggedKey || event.dataTransfer.getData("text/plain");
                if (sourceKey) reorderSessions(sourceKey, key, dropHere === true);
                clearDragState();
              }}
              onDragEnd={clearDragState}
            >
              <button
                type="button"
                className={classNames("session-row", key === selectedKey && "selected")}
                onClick={() => {
                  if (Date.now() - dragEndedAtRef.current < 250) return;
                  onSelect(session);
                }}
                aria-current={key === selectedKey ? "page" : undefined}
                title={query.trim() ? undefined : "拖拽可调整会话顺序"}
              >
                <span className="session-status-slot" aria-hidden="true">
                  {active ? (
                    <LoaderCircle size={13} className="session-running-spinner" />
                  ) : (
                    <span className="session-status-dot" />
                  )}
                </span>
                <span className="session-row-copy">
                  <span className="session-row-top">
                    <span className="session-title">{sessionTitle(session)}</span>
                    <span className="session-time">{formatRelative(session.updatedAt)}</span>
                  </span>
                  <span className="session-preview">
                    {session.preview || "没有预览内容"}
                  </span>
                  <span className="session-meta">
                    <span>{shortPath(session.cwd)}</span>
                    {device ? <span>{device.name}</span> : session.deviceName ? <span>{session.deviceName}</span> : null}
                  </span>
                  {active ? <span className="live-badge">运行中</span> : null}
                  {device && !device.online ? (
                    <span className="session-offline">设备离线</span>
                  ) : null}
                </span>
              </button>
              {!active ? (
                <button
                  type="button"
                  className="session-archive-action"
                  onClick={() => onArchive(session)}
                  title="归档会话"
                  aria-label={`归档 ${sessionTitle(session)}`}
                >
                  <Archive size={13} />
                </button>
              ) : null}
            </div>
          );
        })}

        {hiddenCount > 0 ? (
          <button
            type="button"
            className="show-more-sessions"
            onClick={() => setShowAll(true)}
          >
            显示更多会话（{hiddenCount}）
          </button>
        ) : null}

        {filtered.length === 0 ? (
          <div className="empty-list">
            <div className="empty-icon"><Laptop size={24} /></div>
            <h3>{query ? "没有匹配会话" : "还没有会话"}</h3>
            <p>
              {onlineDevices.length > 0
                ? "新建任务，或刷新会话列表。"
                : "先在工作机启动 Connector，再回来刷新。"}
            </p>
            {query ? (
              <button className="button secondary" onClick={() => setQuery("")}>
                清除搜索
              </button>
            ) : (
              <button className="button secondary" onClick={onOpenSettings}>
                连接工作机
              </button>
            )}
          </div>
        ) : null}
      </div>

      <footer className="sidebar-foot">
        <span className="sidebar-foot-status">
          <span
            className={classNames(
              "status-dot",
              onlineDevices.length > 0 && "online",
            )}
          />
          <span>
            {onlineDevices.length > 0
              ? `${onlineDevices.map((device) => device.name).join(", ")} 在线`
              : relayStatus === "connecting"
                ? "正在连接"
                : "没有在线设备"}
          </span>
        </span>
        <button
          className="icon-button"
          onClick={onRefresh}
          disabled={refreshing || relayStatus !== "open"}
          title="刷新会话"
        >
          <RefreshCw size={16} className={refreshing ? "spin" : undefined} />
        </button>
      </footer>
    </aside>
  );
}
