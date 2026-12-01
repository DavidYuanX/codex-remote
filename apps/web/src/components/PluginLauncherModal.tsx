import { useState } from "react";
import { FlaskConical, Search } from "lucide-react";
import { Modal } from "./Modals";

type InstalledPluginEntry = {
  id: string;
  name: string;
  description: string;
};

type PluginLauncherModalProps = {
  plugins: InstalledPluginEntry[];
  deviceName?: string;
  onOpenPlugin: (pluginId: string) => void;
  onClose: () => void;
};

export function PluginLauncherModal({
  plugins,
  deviceName,
  onOpenPlugin,
  onClose,
}: PluginLauncherModalProps) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? plugins.filter((plugin) =>
        `${plugin.name} ${plugin.description}`.toLowerCase().includes(needle),
      )
    : plugins;

  return (
    <Modal
      title="当前设备插件"
      subtitle={
        deviceName
          ? `${deviceName} · 仅显示已安装且当前可用的插件。`
          : "仅显示已安装且当前可用的插件。"
      }
      onClose={onClose}
    >
      <div className="modal-body form-stack plugin-launcher">
        <div className="tools-search">
          <Search size={15} />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索已安装插件"
            aria-label="搜索已安装插件"
          />
        </div>
        <div className="plugin-launcher-grid">
          {visible.map((plugin) => (
            <button
              type="button"
              className="plugin-launcher-card"
              key={plugin.id}
              onClick={() => {
                onClose();
                onOpenPlugin(plugin.id);
              }}
            >
              <span className="sidebar-plugin-icon"><FlaskConical size={17} /></span>
              <span className="plugin-launcher-copy">
                <strong>{plugin.name}</strong>
                <small>{plugin.description}</small>
              </span>
            </button>
          ))}
          {visible.length === 0 ? (
            <div className="tools-empty">没有匹配的已安装插件。</div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
