import { useMemo, useState } from "react";
import {
  ArrowRightLeft,
  BarChart3,
  Boxes,
  CloudUpload,
  Puzzle,
  Search,
  Settings,
  Wrench,
} from "lucide-react";
import type { ReactNode } from "react";
import { Modal } from "./Modals";

type ToolsMenuModalProps = {
  onOpenHandoffs: () => void;
  onOpenPlugins: () => void;
  onOpenReleaseManagement: () => void;
  releaseManagementAvailable: boolean;
  onOpenUsage: () => void;
  onOpenModels: () => void;
  onOpenSettings: () => void;
  onClose: () => void;
};

type ToolItem = {
  id: string;
  title: string;
  description: string;
  icon: ReactNode;
  action: () => void;
};

export function ToolsMenuModal({
  onOpenHandoffs,
  onOpenPlugins,
  onOpenReleaseManagement,
  releaseManagementAvailable,
  onOpenUsage,
  onOpenModels,
  onOpenSettings,
  onClose,
}: ToolsMenuModalProps) {
  const [query, setQuery] = useState("");
  const tools = useMemo<ToolItem[]>(
    () => [
      {
        id: "handoffs",
        title: "跨机交接",
        description: "生成交接包，并在目标 Connector 创建新会话",
        icon: <ArrowRightLeft size={18} />,
        action: onOpenHandoffs,
      },
      {
        id: "plugins",
        title: "插件管理",
        description: "按设备安装、卸载和检查插件依赖",
        icon: <Puzzle size={18} />,
        action: onOpenPlugins,
      },
      ...(releaseManagementAvailable
        ? [{
            id: "release-management",
            title: "发布管理",
            description: "审批 CI Release 或手动查询上游更新源",
            icon: <CloudUpload size={18} />,
            action: onOpenReleaseManagement,
          }]
        : []),
      {
        id: "usage",
        title: "用量统计",
        description: "查看模型、Provider、项目和每日 Token 用量",
        icon: <BarChart3 size={18} />,
        action: onOpenUsage,
      },
      {
        id: "models",
        title: "模型中心",
        description: "管理模型目录、Provider 和推理强度",
        icon: <Boxes size={18} />,
        action: onOpenModels,
      },
      {
        id: "settings",
        title: "设备与设置",
        description: "配对设备、共享、成员和浏览器通知",
        icon: <Settings size={18} />,
        action: onOpenSettings,
      },
    ],
    [onOpenHandoffs, onOpenModels, onOpenPlugins, onOpenReleaseManagement, onOpenSettings, onOpenUsage, releaseManagementAvailable],
  );
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? tools.filter((tool) => `${tool.title} ${tool.description}`.toLowerCase().includes(needle))
    : tools;

  return (
    <Modal
      title="系统功能"
      subtitle="系统级功能集中管理；用户插件按 Connector 设备独立安装。"
      onClose={onClose}
    >
      <div className="modal-body form-stack tools-menu">
        <div className="tools-search">
          <Search size={15} />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索系统功能"
            aria-label="搜索系统功能"
          />
        </div>
        <div className="tools-grid">
          {visible.map((tool) => (
            <button
              type="button"
              className="tool-card"
              key={tool.id}
              onClick={() => {
                onClose();
                tool.action();
              }}
            >
              <span className="tool-card-icon">{tool.icon}</span>
              <span className="tool-card-copy">
                <strong>{tool.title}</strong>
                <small>{tool.description}</small>
              </span>
            </button>
          ))}
          {visible.length === 0 ? (
            <div className="tools-empty"><Wrench size={18} /> 没有匹配的系统功能。</div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
