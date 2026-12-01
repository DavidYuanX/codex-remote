import { useMemo, useState } from "react";
import {
  ArrowLeft,
  Check,
  Download,
  LoaderCircle,
  Puzzle,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import type {
  ClientRequestMethod,
  DeviceSummary,
  PluginCatalogEntry,
} from "@codex-remote/protocol";

type PluginManagerViewProps = {
  devices: DeviceSummary[];
  catalogs: Record<string, PluginCatalogEntry[]>;
  loading: boolean;
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onRefresh: () => Promise<void>;
  onBack: () => void;
};

function permissionLabel(device: DeviceSummary): string {
  if (device.permission === "owner") return "我的设备";
  if (device.permission === "control") return "可控制";
  if (device.permission === "view") return "只读";
  return "无权限";
}

export function PluginManagerView({
  devices,
  catalogs,
  loading,
  sendRequest,
  onRefresh,
  onBack,
}: PluginManagerViewProps) {
  const [busyKey, setBusyKey] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const onlineCount = useMemo(() => devices.filter((device) => device.online).length, [devices]);

  async function togglePlugin(device: DeviceSummary, plugin: PluginCatalogEntry) {
    const key = `${device.id}:${plugin.id}`;
    if (plugin.installed) {
      const confirmed = window.confirm(`从“${device.name}”卸载插件“${plugin.name}”？`);
      if (!confirmed) return;
    }
    setBusyKey(key);
    setError("");
    setNotice("");
    try {
      await sendRequest(
        plugin.installed ? "plugin.uninstall" : "plugin.install",
        { pluginId: plugin.id },
        device.id,
      );
      await onRefresh();
      setNotice(`${device.name} · ${plugin.name}${plugin.installed ? " 已卸载" : " 已安装"}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyKey("");
    }
  }

  async function updatePlugin(device: DeviceSummary, plugin: PluginCatalogEntry) {
    const key = `${device.id}:${plugin.id}`;
    setBusyKey(key);
    setError("");
    setNotice("");
    try {
      await sendRequest("plugin.install", { pluginId: plugin.id }, device.id);
      await onRefresh();
      setNotice(`${device.name} · ${plugin.name} 已更新到 v${plugin.version}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyKey("");
    }
  }

  return (
    <section className="plugin-manager-view">
      <header className="plugin-manager-head">
        <button className="icon-button" onClick={onBack} title="返回" aria-label="返回">
          <ArrowLeft size={18} />
        </button>
        <div className="plugin-manager-title">
          <div className="automation-eyebrow"><Puzzle size={13} /> PLUGIN MANAGER</div>
          <h1>插件管理</h1>
          <p>插件按 Connector 设备独立安装；只有已安装且可用的插件才会出现在侧栏。</p>
        </div>
        <button
          className="button secondary small"
          onClick={() => {
            setError("");
            setNotice("");
            void onRefresh();
          }}
          disabled={loading}
        >
          {loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}
          刷新
        </button>
      </header>

      <div className="plugin-manager-scroll">
        <div className="plugin-manager-summary">
          <div>
            <strong>{devices.length}</strong>
            <span>台可见设备</span>
          </div>
          <div>
            <strong>{onlineCount}</strong>
            <span>台在线</span>
          </div>
          <div>
            <strong>{Object.values(catalogs).flat().filter((plugin) => plugin.installed).length}</strong>
            <span>个已安装实例</span>
          </div>
        </div>

        {notice ? <div className="plugin-manager-notice"><Check size={15} /> {notice}</div> : null}
        {error ? <div className="error-banner">{error}</div> : null}

        {devices.length === 0 ? (
          <div className="plugin-manager-empty">
            <Server size={28} />
            <strong>还没有可用设备</strong>
            <span>先在“设备与设置”中配对并启动 Connector。</span>
          </div>
        ) : (
          <div className="plugin-device-list">
            {devices.map((device) => {
              const plugins = catalogs[device.id] || [];
              const canControl = device.permission === "owner" || device.permission === "control";
              return (
                <section className="plugin-device-card" key={device.id}>
                  <header>
                    <span className={device.online ? "status-dot online" : "status-dot"} />
                    <Server size={18} />
                    <div>
                      <strong>{device.name}</strong>
                      <span>{device.online ? "在线" : "离线"} · {permissionLabel(device)}</span>
                    </div>
                  </header>

                  {!device.online ? (
                    <div className="plugin-device-note">Connector 离线，无法读取或修改插件状态。</div>
                  ) : !canControl ? (
                    <div className="plugin-device-note">当前账号对该设备只有只读权限。</div>
                  ) : loading && plugins.length === 0 ? (
                    <div className="plugin-device-note"><LoaderCircle size={14} className="spin" /> 正在读取插件目录…</div>
                  ) : plugins.length === 0 ? (
                    <div className="plugin-device-note">Connector 尚未返回插件目录，请刷新重试。</div>
                  ) : (
                    <div className="plugin-card-list">
                      {plugins.map((plugin) => {
                        const busy = busyKey === `${device.id}:${plugin.id}`;
                        return (
                          <article className="plugin-card" key={plugin.id}>
                            <div className="plugin-card-copy">
                              <div className="plugin-card-title">
                                <strong>{plugin.name}</strong>
                                <span className={plugin.installed && plugin.available && !plugin.updateAvailable ? "plugin-badge installed" : "plugin-badge"}>
                                  {plugin.updateAvailable
                                    ? "有更新"
                                    : plugin.installed
                                      ? plugin.available ? "已安装" : "不可用"
                                      : plugin.available ? "可安装" : "未检测到"}
                                </span>
                              </div>
                              <p>{plugin.description}</p>
                              <code>
                                {plugin.id} · 最新 v{plugin.version}
                                {plugin.installedVersion ? ` · 已安装 v${plugin.installedVersion}` : ""}
                              </code>
                              {!plugin.available ? (
                                <span className="plugin-card-hint">{plugin.reason || "当前 Connector 工作区未检测到插件依赖。"}</span>
                              ) : null}
                            </div>
                            <div className="plugin-card-actions">
                              {plugin.updateAvailable ? (
                                <button
                                  className="button primary small"
                                  disabled={busy || !device.online || !plugin.available}
                                  onClick={() => void updatePlugin(device, plugin)}
                                >
                                  {busy ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
                                  更新
                                </button>
                              ) : null}
                              <button
                                className={plugin.installed && !plugin.updateAvailable ? "button secondary small" : "button primary small"}
                                disabled={busy || !device.online || !plugin.available}
                                onClick={() => void togglePlugin(device, plugin)}
                              >
                                {busy ? (
                                  <LoaderCircle size={14} className="spin" />
                                ) : plugin.installed ? (
                                  <Trash2 size={14} />
                                ) : (
                                  <Download size={14} />
                                )}
                                {plugin.installed ? "卸载" : "安装"}
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
