import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Sparkles } from "lucide-react";
import type { CodexItemEntry } from "@codex-remote/protocol";
import { classNames } from "../utils";
import { ItemView } from "./ItemView";

type ActivityGroupProps = {
  entries: CodexItemEntry[];
  streams: Record<string, string>;
  outputs: Record<string, string>;
  live?: boolean;
  onPreviewImage?: (src: string, name: string) => void;
  onOpenFile?: (path: string) => void;
};

function itemType(entry: CodexItemEntry): string {
  return String(entry.item?.type || "unknown");
}

const ACTIVITY_TYPES = new Set([
  "reasoning",
  "commandExecution",
  "fileChange",
  "webSearch",
  "mcpToolCall",
  "dynamicToolCall",
]);

export function isActivityItem(entry: CodexItemEntry): boolean {
  return ACTIVITY_TYPES.has(itemType(entry));
}

export function ActivityGroup({
  entries,
  streams,
  outputs,
  live = false,
  onPreviewImage,
  onOpenFile,
}: ActivityGroupProps) {
  const active = entries.some((entry) => {
    const status = String(entry.item?.status || "");
    return !entry.completedAtMs || ["inProgress", "in_progress", "running"].includes(status);
  });
  const [showLive, setShowLive] = useState(active);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (active) {
      setShowLive(true);
      return;
    }
    if (!showLive) return;
    const timer = window.setTimeout(() => setShowLive(false), 1500);
    return () => window.clearTimeout(timer);
  }, [active, showLive]);

  const summary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const type = itemType(entry);
      counts.set(type, (counts.get(type) || 0) + 1);
    }
    if (entries.length === 1) {
      const type = itemType(entries[0]);
      if (type === "reasoning") return "思考过程";
      if (type === "commandExecution") return "运行 1 个命令";
      if (type === "fileChange") return "修改文件";
      if (type === "webSearch") return "网页搜索";
      if (type === "mcpToolCall" || type === "dynamicToolCall") return "工具调用";
    }
    const parts: string[] = [];
    const commands = counts.get("commandExecution") || 0;
    const reasoning = counts.get("reasoning") || 0;
    const files = counts.get("fileChange") || 0;
    if (reasoning) parts.push(`${reasoning} 段思考`);
    if (commands) parts.push(`${commands} 个命令`);
    if (files) parts.push(`${files} 个文件变更`);
    const covered = reasoning + commands + files;
    if (entries.length > covered) parts.push(`${entries.length - covered} 项工具活动`);
    return parts.join(" · ") || `${entries.length} 项活动`;
  }, [entries]);

  return (
    <details
      className={classNames("activity-run", open && "open")}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Sparkles size={14} />
        <span>{summary}</span>
        {live && showLive ? <span className="activity-run-live">运行中</span> : null}
        <ChevronDown size={14} className="activity-run-chevron" />
      </summary>
      {open ? (
        <div className="activity-run-body">
          {entries.map((entry) => {
            const itemId = String(entry.item?.id || "");
            return (
              <ItemView
                key={itemId || `${entry.turnId}-${entry.startedAtMs}`}
                entry={entry}
                streamText={streams[itemId]}
                commandOutput={outputs[itemId]}
                onPreviewImage={onPreviewImage}
                onOpenFile={onOpenFile}
              />
            );
          })}
        </div>
      ) : null}
    </details>
  );
}
