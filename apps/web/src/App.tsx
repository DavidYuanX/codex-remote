import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LoaderCircle,
  Plus,
  Sparkles,
} from "lucide-react";
import type { PluginCatalogEntry, SessionSummary } from "@codex-remote/protocol";
import { getMe, logout, type CurrentUser } from "./api";
import { AdminSessionsView } from "./components/AdminSessionsView";
import { ArchivedSessionsModal } from "./components/ArchivedSessionsModal";
import { ChatView } from "./components/ChatView";
import { HandoffInboxModal } from "./components/HandoffInboxModal";
import { LoginScreen, SessionShareModal, SettingsModal } from "./components/Modals";
import { ModelCenterView } from "./components/ModelCenterView";
import { NewSessionView } from "./components/NewSessionView";
import { PluginManagerView } from "./components/PluginManagerView";
import { ReleaseManagementModal } from "./components/ReleaseManagementModal";
import { SessionHandoffModal } from "./components/SessionHandoffModal";
import { SessionList } from "./components/SessionList";
import { ToolsMenuModal } from "./components/ToolsMenuModal";
import { UsageView } from "./components/UsageView";
import { useRelay } from "./useRelay";
import { classNames, compareVersions, sessionTitle, shortPath } from "./utils";
import {
  notificationPermission,
  notifyForEvent,
  requestNotificationPermission,
  type NotificationPermissionState,
} from "./notifications";

type Selection = { deviceId: string; threadId: string };

function selectionFromLocation(): Selection | null {
  const params = new URLSearchParams(window.location.search);
  const deviceId = params.get("device")?.trim();
  const threadId = params.get("thread")?.trim();
  return deviceId && threadId ? { deviceId, threadId } : null;
}

function isNewSessionRoute(): boolean {
  return new URLSearchParams(window.location.search).get("new") === "1";
}

type ToastState = {
  message: string;
  tone: "success" | "error";
  actionLabel?: string;
  action?: () => void;
};

function sameBuildCommit(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  const length = Math.min(a.length, b.length);
  return length >= 7 && a.slice(0, length) === b.slice(0, length);
}

type LatestConnectorBuild = {
  version: string;
  commit: string;
  builtAt: string;
  protocolVersion: number;
  minConnectorVersion: string;
  minSelfUpdateVersion: string;
};

export default function App() {
  const [currentUser, setCurrentUser] = useState<CurrentUser | null | undefined>(undefined);
  const [selected, setSelected] = useState<Selection | null>(() => selectionFromLocation());
  const [showNew, setShowNew] = useState(() => !selectionFromLocation() && isNewSessionRoute());
  const [showSettings, setShowSettings] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [showPlugins, setShowPlugins] = useState(false);
  const [showShare, setShowShare] = useState(false);
  const [showHandoff, setShowHandoff] = useState(false);
  const [showHandoffInbox, setShowHandoffInbox] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showReleaseManagement, setShowReleaseManagement] = useState(false);
  const [showAdminSessions, setShowAdminSessions] = useState(false);
  const [adminSessionDeviceId, setAdminSessionDeviceId] = useState<string | null>(null);
  const [pluginCatalogs, setPluginCatalogs] = useState<Record<string, PluginCatalogEntry[]>>({});
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [forkNotice, setForkNotice] = useState("");
  const [toast, setToast] = useState<ToastState | null>(null);
  const [latestConnector, setLatestConnector] = useState<LatestConnectorBuild | null>(null);
  const [notificationState, setNotificationState] = useState<NotificationPermissionState>(() =>
    notificationPermission(),
  );
  const relay = useRelay(Boolean(currentUser));
  const lastSyncEpochRef = useRef(relay.syncEpoch);

  useEffect(() => {
    void getMe()
      .then(setCurrentUser)
      .catch(() => setCurrentUser(null));
  }, []);

  useEffect(() => {
    void fetch("/install/connector-build.json", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null)
      .then((value: LatestConnectorBuild | null) => setLatestConnector(value))
      .catch(() => setLatestConnector(null));
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("device");
    url.searchParams.delete("thread");
    url.searchParams.delete("new");
    if (showNew) {
      url.searchParams.set("new", "1");
    } else if (selected) {
      url.searchParams.set("device", selected.deviceId);
      url.searchParams.set("thread", selected.threadId);
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(window.history.state, "", nextUrl);
    }
  }, [selected, showNew]);

  useEffect(() => {
    if (!currentUser) return;
    return relay.subscribe(notifyForEvent);
  }, [currentUser, relay.subscribe]);

  useEffect(() => {
    if (relay.syncEpoch === lastSyncEpochRef.current) return;
    lastSyncEpochRef.current = relay.syncEpoch;
    void relay.refreshSessions().catch(() => {
      // The connection badge communicates the failure.
    });
  }, [relay.refreshSessions, relay.syncEpoch]);

  useEffect(() => {
    if (!forkNotice) return;
    const timer = window.setTimeout(() => setForkNotice(""), 15_000);
    return () => window.clearTimeout(timer);
  }, [forkNotice]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), toast.actionLabel ? 8_000 : 4_500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  async function enableNotifications() {
    setNotificationState(await requestNotificationPermission());
  }

  const selectedSession = useMemo<SessionSummary | null>(() => {
    if (!selected) return null;
    return (
      relay.sessions.find(
        (session) =>
          session.deviceId === selected.deviceId && session.threadId === selected.threadId,
      ) || null
    );
  }, [relay.sessions, selected]);

  const devices = useMemo(() => {
    if (!latestConnector) return relay.devices;
    return relay.devices.map((device) => {
      const installed = device.connectorVersion || "";
      const versionOlder = !installed || compareVersions(installed, latestConnector.version) < 0;
      const commitDifferent = Boolean(
        installed &&
        compareVersions(installed, latestConnector.version) === 0 &&
        device.connectorCommit &&
        latestConnector.commit &&
        !sameBuildCommit(device.connectorCommit, latestConnector.commit),
      );
      return {
        ...device,
        connectorUpdateAvailable: versionOlder || commitDifferent,
        connectorLatestVersion: latestConnector.version,
        connectorCanSelfUpdate:
          device.connectorInstallMode === "installer" &&
          Boolean(installed) &&
          compareVersions(installed, latestConnector.minSelfUpdateVersion) >= 0,
      };
    });
  }, [latestConnector, relay.devices]);

  const selectedDevice = useMemo(
    () => devices.find((device) => device.id === selected?.deviceId) || null,
    [devices, selected?.deviceId],
  );

  const pluginDeviceKey = devices
    .map((device) => `${device.id}:${device.online ? 1 : 0}:${device.permission || ""}`)
    .sort()
    .join("|");

  const loadPluginCatalogs = useCallback(async () => {
    const visibleDevices = devices.filter(
      (device) => device.online && Boolean(device.permission),
    );
    if (visibleDevices.length === 0) {
      setPluginCatalogs({});
      return;
    }
    setPluginsLoading(true);
    try {
      const entries = await Promise.all(
        visibleDevices.map(async (device) => {
          const result = await relay.sendRequest<{ plugins?: PluginCatalogEntry[] }>(
            "plugin.list",
            {},
            device.id,
          );
          return [device.id, Array.isArray(result.plugins) ? result.plugins : []] as const;
        }),
      );
      setPluginCatalogs(Object.fromEntries(entries));
    } finally {
      setPluginsLoading(false);
    }
  }, [devices, relay.sendRequest]);

  useEffect(() => {
    if (relay.status !== "open") return;
    void loadPluginCatalogs().catch(() => {
      // Plugin manager surfaces per-device failures on its next refresh.
    });
  }, [loadPluginCatalogs, pluginDeviceKey, relay.status, relay.syncEpoch]);

  async function updateConnector(deviceId: string): Promise<void> {
    try {
      await relay.sendRequest("connector.update", {}, deviceId);
      setToast({ message: "Connector 升级已启动，设备重连后会自动刷新版本。", tone: "success" });
    } catch (error) {
      setToast({
        message: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
      throw error;
    }
  }

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await relay.refreshSessions();
    } catch {
      // The connection badge communicates the failure.
    } finally {
      setRefreshing(false);
    }
  }

  async function restoreSession(session: SessionSummary): Promise<void> {
    try {
      await relay.sendRequest(
        "session.archive",
        { threadId: session.threadId, archived: false },
        session.deviceId,
      );
      setToast({
        message: `已恢复「${sessionTitle(session)}」`,
        tone: "success",
      });
    } catch (error) {
      setToast({
        message: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
    }
  }

  async function archiveSession(session: SessionSummary): Promise<void> {
    try {
      await relay.sendRequest(
        "session.archive",
        { threadId: session.threadId, archived: true },
        session.deviceId,
      );
      setToast({
        message: `已归档「${sessionTitle(session)}」`,
        tone: "success",
        actionLabel: "撤销",
        action: () => void restoreSession(session),
      });
    } catch (error) {
      setToast({
        message: error instanceof Error ? error.message : String(error),
        tone: "error",
      });
    }
  }

  async function signOut() {
    await logout().catch(() => {});
    setCurrentUser(null);
    setSelected(null);
    setShowShare(false);
    setShowHandoff(false);
    setShowHandoffInbox(false);
    setShowTools(false);
    setShowReleaseManagement(false);
    setShowAdminSessions(false);
    setShowSettings(false);
    setShowPlugins(false);
  }

  if (currentUser === undefined) {
    return (
      <div className="boot-screen">
        <div className="brand-mark large"><LoaderCircle size={24} className="spin" /></div>
        <span>正在连接 Codex Remote</span>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginScreen onLogin={setCurrentUser} />;
  }

  const selectedKey = selected ? `${selected.deviceId}:${selected.threadId}` : null;
  const chatOpen = Boolean(selected) || showNew || showUsage || showModels || showPlugins || showAdminSessions;

  return (
    <div className={classNames("app", chatOpen && "chat-open")}>
      <SessionList
        orderScope={currentUser.id}
        sessions={relay.sessions}
        devices={devices}
        devicePlugins={{}}
        selectedKey={showUsage || showModels || showPlugins || showAdminSessions ? null : selectedKey}
        relayStatus={relay.status}
        refreshing={refreshing}
        onSelect={(session) => {
          setShowUsage(false);
          setShowModels(false);
          setShowPlugins(false);
          setShowAdminSessions(false);
          setShowShare(false);
          setShowNew(false);
          setForkNotice("");
          setSelected({ deviceId: session.deviceId, threadId: session.threadId });
        }}
        onNew={() => {
          setShowUsage(false);
          setShowModels(false);
          setShowPlugins(false);
          setShowAdminSessions(false);
          setShowShare(false);
          setShowNew(true);
        }}
        onRefresh={() => void refresh()}
        onArchive={(session) => void archiveSession(session)}
        onOpenArchive={() => setShowArchive(true)}
        onOpenSettings={() => setShowSettings(true)}
        onOpenTools={() => setShowTools(true)}
        onOpenDevicePlugin={() => {}}
        onOpenDevicePluginPicker={() => {}}
        onOpenAdminSessions={(deviceId) => {
          setAdminSessionDeviceId(deviceId || null);
          setShowNew(false);
          setShowUsage(false);
          setShowModels(false);
          setShowPlugins(false);
          setSelected(null);
          setShowAdminSessions(true);
        }}
        showDevices={currentUser.role === "admin"}
      />

      <main className="main-pane">
        {showAdminSessions ? (
          <AdminSessionsView
            devices={devices}
            initialDeviceId={adminSessionDeviceId}
            onOpenSession={(session) => {
              setShowAdminSessions(false);
              setSelected({ deviceId: session.deviceId, threadId: session.threadId });
            }}
            onBack={() => setShowAdminSessions(false)}
          />
        ) : showPlugins ? (
          <PluginManagerView
            devices={devices.filter((device) => Boolean(device.permission))}
            catalogs={pluginCatalogs}
            loading={pluginsLoading}
            sendRequest={relay.sendRequest}
            onRefresh={loadPluginCatalogs}
            onBack={() => setShowPlugins(false)}
          />
        ) : showModels ? (
          <ModelCenterView
            devices={devices.filter((device) => device.permission !== "view")}
            initialDeviceId={selected?.deviceId}
            sendRequest={relay.sendRequest}
            onBack={() => setShowModels(false)}
          />
        ) : showUsage ? (
          <UsageView
            devices={devices.filter((device) => device.permission !== "view")}
            initialDeviceId={selected?.deviceId}
            sendRequest={relay.sendRequest}
            onBack={() => setShowUsage(false)}
          />
        ) : showNew ? (
          <NewSessionView
            relay={relay}
            sessions={relay.sessions}
            devices={devices.filter((device) => device.permission !== "view")}
            preferenceScope={currentUser.id}
            onCancel={() => setShowNew(false)}
            onCreated={(session, notice) => {
              setShowNew(false);
              setForkNotice(notice || "");
              setSelected({ deviceId: session.deviceId, threadId: session.threadId });
              void relay.refreshSessions();
            }}
          />
        ) : selected ? (
          <ChatView
            relay={relay}
            viewer={{ userId: currentUser.id, displayName: currentUser.displayName }}
            deviceId={selected.deviceId}
            deviceName={
              devices.find((device) => device.id === selected.deviceId)?.name ||
              selectedSession?.deviceName ||
              undefined
            }
            threadId={selected.threadId}
            session={selectedSession}
            notice={forkNotice}
            onShare={
              currentUser.role === "admin" || selectedDevice?.permission === "owner"
                ? () => setShowShare(true)
                : undefined
            }
            onHandoff={
              currentUser.role === "admin" || selectedDevice?.permission === "owner"
                ? () => setShowHandoff(true)
                : undefined
            }
            onBack={() => {
              setForkNotice("");
              setSelected(null);
            }}
          />
        ) : (
          <section className="welcome-pane">
            <div className="welcome-card">
              <div className="welcome-icon"><Sparkles size={24} /></div>
              <div className="eyebrow">Codex Remote</div>
              <h1>随时接回你的 Codex 会话</h1>
              <p>
                从左侧打开最近的会话，查看执行进度、继续对话或处理审批。
              </p>
              <button className="button primary welcome-action" onClick={() => setShowNew(true)}>
                <Plus size={16} /> 新建任务
              </button>
              <div className="welcome-meta">
                <span>{devices.filter((device) => device.online).length} 台设备在线</span>
                <span>{relay.sessions.length} 个会话</span>
                {devices[0] ? <span>{shortPath(devices[0].name)}</span> : null}
              </div>
            </div>
          </section>
        )}
      </main>

      {showSettings ? (
        <SettingsModal
          user={currentUser}
          devices={devices}
          notificationState={notificationState}
          onEnableNotifications={() => void enableNotifications()}
          onUpdateDevice={(deviceId) => updateConnector(deviceId)}
          onClose={() => setShowSettings(false)}
          onLogout={() => void signOut()}
        />
      ) : null}

      {showArchive ? (
        <ArchivedSessionsModal
          relay={relay}
          sessions={relay.sessions}
          devices={devices}
          onClose={() => setShowArchive(false)}
        />
      ) : null}

      {showShare && selected && selectedSession ? (
        <SessionShareModal
          deviceId={selected.deviceId}
          threadId={selected.threadId}
          session={selectedSession}
          onClose={() => setShowShare(false)}
        />
      ) : null}

      {showHandoff && selected && selectedSession ? (
        <SessionHandoffModal
          deviceId={selected.deviceId}
          threadId={selected.threadId}
          session={selectedSession}
          sendRequest={relay.sendRequest}
          onClose={() => setShowHandoff(false)}
        />
      ) : null}

      {showHandoffInbox ? (
        <HandoffInboxModal
          devices={devices}
          sendRequest={relay.sendRequest}
          onCreated={(session) => {
            setShowHandoffInbox(false);
            setSelected({ deviceId: session.deviceId, threadId: session.threadId });
            void relay.refreshSessions();
          }}
          onClose={() => setShowHandoffInbox(false)}
        />
      ) : null}

      {showTools ? (
        <ToolsMenuModal
          onOpenHandoffs={() => setShowHandoffInbox(true)}
          releaseManagementAvailable={currentUser.role === "admin"}
          onOpenReleaseManagement={() => {
            setShowNew(false);
            setShowUsage(false);
            setShowModels(false);
            setShowPlugins(false);
            setShowAdminSessions(false);
            setShowReleaseManagement(true);
          }}
          onOpenPlugins={() => {
            setShowNew(false);
            setShowUsage(false);
            setShowModels(false);
            setShowAdminSessions(false);
            setSelected(null);
            setShowPlugins(true);
          }}
          onOpenUsage={() => {
            setShowNew(false);
            setShowModels(false);
            setShowPlugins(false);
            setShowAdminSessions(false);
            setShowUsage(true);
          }}
          onOpenModels={() => {
            setShowNew(false);
            setShowUsage(false);
            setShowPlugins(false);
            setShowAdminSessions(false);
            setShowModels(true);
          }}
          onOpenSettings={() => setShowSettings(true)}
          onClose={() => setShowTools(false)}
        />
      ) : null}

      {showReleaseManagement ? (
        <ReleaseManagementModal onClose={() => setShowReleaseManagement(false)} />
      ) : null}

      {toast ? (
        <div
          className={classNames("app-toast", toast.tone === "error" && "is-error")}
          role={toast.tone === "error" ? "alert" : "status"}
        >
          <span>{toast.message}</span>
          {toast.actionLabel && toast.action ? (
            <button
              type="button"
              onClick={() => {
                const action = toast.action;
                setToast(null);
                action?.();
              }}
            >
              {toast.actionLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
