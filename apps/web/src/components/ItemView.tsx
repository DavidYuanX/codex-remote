import {
  Children,
  isValidElement,
  memo,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Brain,
  ChevronDown,
  FileText,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { CodexItemEntry } from "@codex-remote/protocol";
import { extractUserImages, extractUserText, shortPath } from "../utils";
import { CollapsibleUserText } from "./CollapsibleUserText";
import { CopyButton } from "./CopyButton";

type ItemViewProps = {
  entry: CodexItemEntry;
  streamText?: string;
  commandOutput?: string;
  imageUrls?: Record<string, string>;
  onPreviewImage?: (src: string, name: string) => void;
  onOpenFile?: (path: string) => void;
};

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="code-block json-block">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function textContent(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return textContent(child.props.children);
      }
      return "";
    })
    .join("");
}

function MarkdownCodeBlock({
  node: _node,
  children,
  className,
  ...props
}: ComponentPropsWithoutRef<"pre"> & { node?: unknown }) {
  return (
    <div className="markdown-code-block">
      <CopyButton text={textContent(children)} />
      <pre className={className} {...props}>{children}</pre>
    </div>
  );
}

function localFilePath(href: string | undefined): string | null {
  if (!href) return null;
  if (href.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(href).pathname);
    } catch {
      return null;
    }
  }
  if (/^\/[^/]/.test(href) || /^[A-Za-z]:[\\/]/.test(href)) {
    try {
      return decodeURIComponent(href);
    } catch {
      return href;
    }
  }
  return null;
}

function MarkdownLink({
  node: _node,
  href,
  children,
  onOpenFile,
  ...props
}: ComponentPropsWithoutRef<"a"> & {
  node?: unknown;
  onOpenFile?: (path: string) => void;
}) {
  const localPath = localFilePath(href);
  if (localPath && onOpenFile) {
    return (
      <a
        {...props}
        href={href}
        className="local-file-link"
        title="在 Codex Remote 中预览"
        onClick={(event) => {
          event.preventDefault();
          onOpenFile(localPath);
        }}
      >
        {children}
      </a>
    );
  }
  return (
    <a {...props} href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

function MarkdownText({
  children,
  onOpenFile,
}: {
  children: string;
  onOpenFile?: (path: string) => void;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        pre: MarkdownCodeBlock,
        a: (props) => <MarkdownLink {...props} onOpenFile={onOpenFile} />,
      }}
    >
      {children}
    </ReactMarkdown>
  );
}

const MAX_DISPLAY_OUTPUT = 20_000;

function statusLabel(status: unknown): string {
  const value = String(status || "");
  if (["inProgress", "in_progress", "running", "pending"].includes(value)) return "运行中";
  if (["completed", "success"].includes(value)) return "完成";
  if (["failed", "error"].includes(value)) return "失败";
  if (["declined", "cancelled", "canceled", "interrupted"].includes(value)) return "已停止";
  return "";
}

function isRunning(status: unknown): boolean {
  return ["inProgress", "in_progress", "running", "pending"].includes(String(status || ""));
}

function compact(value: string, max = 120): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function TimelineSummary({
  icon,
  title,
  status,
}: {
  icon: ReactNode;
  title: string;
  status?: unknown;
}) {
  const label = statusLabel(status);
  return (
    <summary className="timeline-summary">
      <ChevronDown size={12} className="marker-chevron" />
      <span className="marker-icon">{icon}</span>
      <span className="marker-title" title={title}>{title}</span>
      {label ? (
        <span className={isRunning(status) ? "marker-status running" : "marker-status"}>
          {label}
        </span>
      ) : null}
    </summary>
  );
}

export const ItemView = memo(function ItemView({
  entry,
  streamText,
  commandOutput,
  imageUrls,
  onPreviewImage,
  onOpenFile,
}: ItemViewProps) {
  const item = entry.item || {};
  const type = String(item.type || "unknown");
  const itemId = String(item.id || "");

  if (type === "userMessage") {
    const text = extractUserText(item);
    const images = extractUserImages(item);
    return (
      <article className="message message-user" id={`item-${itemId}`}>
        {entry.sender ? (
          <div className="message-sender" title={entry.sender.userId}>
            {entry.sender.displayName}
          </div>
        ) : null}
        <div className="user-bubble">
          {images.length > 0 ? (
            <div className="message-images">
              {images.map((image, index) => {
                const source = imageUrls?.[image.path];
                if (!source) {
                  return (
                  <span className="message-image loading" key={`${image.path}-${index}`}>
                    正在载入图片…
                  </span>
                  );
                }
                if (onPreviewImage) {
                  return (
                    <button
                      key={`${image.path}-${index}`}
                      type="button"
                      className="message-image"
                      onClick={() => onPreviewImage(source, image.name)}
                      title={`预览 ${image.name}`}
                      aria-label={`预览图片 ${image.name}`}
                    >
                      <img src={source} alt={image.name} loading="lazy" />
                    </button>
                  );
                }
                return (
                  <a
                    key={`${image.path}-${index}`}
                    className="message-image"
                    href={source}
                    target="_blank"
                    rel="noreferrer"
                    title={image.name}
                  >
                    <img src={source} alt={image.name} loading="lazy" />
                  </a>
                );
              })}
            </div>
          ) : null}
          {text ? <CollapsibleUserText text={text} /> : null}
          {!text && images.length === 0 ? <span className="muted">[空消息]</span> : null}
        </div>
      </article>
    );
  }

  if (type === "agentMessage") {
    const text = streamText || String(item.text || "");
    return (
      <article className="message message-agent" id={`item-${itemId}`}>
        <div className="markdown-body">
          <MarkdownText onOpenFile={onOpenFile}>{text}</MarkdownText>
        </div>
        {!entry.completedAtMs && streamText ? (
          <div className="streaming-status" role="status">
            <span /> 生成中
          </div>
        ) : null}
      </article>
    );
  }

  if (type === "reasoning") {
    const summary = Array.isArray(item.summary) ? item.summary.map(String).join("\n") : "";
    const content = Array.isArray(item.content) ? item.content.map(String).join("\n") : "";
    const text = summary || content;
    if (!text) return null;
    const inline = !text.includes("\n") && text.trim().length <= 80
      ? compact(text.replace(/[*_~`#>]+/g, ""), 80)
      : "";
    if (inline) {
      return (
        <div className="static-marker reasoning-marker">
          <span className="marker-icon"><Brain size={14} /></span>
          <span className="marker-title">{inline}</span>
        </div>
      );
    }
    return (
      <details className="timeline-marker reasoning-marker">
        <TimelineSummary icon={<Brain size={14} />} title="思考过程" />
        <div className="marker-body reasoning-body markdown-body">
          <MarkdownText onOpenFile={onOpenFile}>{text}</MarkdownText>
        </div>
      </details>
    );
  }

  if (type === "commandExecution") {
    const output = String(item.aggregatedOutput || commandOutput || "");
    const truncated = output.length > MAX_DISPLAY_OUTPUT;
    const visibleOutput = truncated ? output.slice(0, MAX_DISPLAY_OUTPUT) : output;
    const command = String(item.command || "");
    return (
      <details className={isRunning(item.status) ? "timeline-marker tool-marker is-running" : "timeline-marker tool-marker"}>
        <TimelineSummary
          icon={<Terminal size={14} />}
          title={command ? `运行 ${compact(command)}` : "运行命令"}
          status={item.status}
        />
        <div className="marker-body">
          <div className="tool-detail">
            {command ? <pre className="tool-command">{command}</pre> : null}
            {item.cwd ? <div className="tool-cwd">{String(item.cwd)}</div> : null}
            {output ? (
              <>
                <pre className="tool-output">{visibleOutput}</pre>
                {truncated ? <div className="tool-truncated">输出过长，已截断显示。</div> : null}
              </>
            ) : (
              <div className="tool-empty">{isRunning(item.status) ? "等待输出…" : "没有输出"}</div>
            )}
          </div>
        </div>
      </details>
    );
  }

  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const firstPath = changes[0]?.path ? shortPath(String(changes[0].path)) : "";
    const title = changes.length === 1 && firstPath
      ? `修改 ${firstPath}`
      : changes.length > 1
        ? `修改 ${changes.length} 个文件`
        : "文件变更";
    return (
      <details className="timeline-marker tool-marker">
        <TimelineSummary icon={<FileText size={14} />} title={title} status={item.status} />
        <div className="marker-body">
          <div className="tool-detail file-change-list">
          {changes.map((change: any, index: number) => (
            <details key={`${change.path || "file"}-${index}`} className="file-change">
              <summary>
                <span>{String(change.path || "文件")}</span>
                <span className="muted">{String(change.kind || "")}</span>
              </summary>
              {change.diff ? <pre className="code-block diff-block">{String(change.diff)}</pre> : null}
            </details>
          ))}
          {changes.length === 0 ? <div className="muted">文件变更已记录</div> : null}
          </div>
        </div>
      </details>
    );
  }

  if (type === "plan") {
    return (
      <details className="timeline-marker plan-marker">
        <TimelineSummary icon={<Brain size={14} />} title="执行计划" status={item.status} />
        <div className="marker-body plan-body markdown-body">
          <MarkdownText onOpenFile={onOpenFile}>{String(item.text || "")}</MarkdownText>
        </div>
      </details>
    );
  }

  if (type === "webSearch") {
    const query = compact(String(item.query || "网页搜索"), 140);
    return (
      <div className="static-marker">
        <span className="marker-icon"><Search size={14} /></span>
        <span className="marker-title" title={query}>搜索 {query}</span>
      </div>
    );
  }

  if (type === "mcpToolCall" || type === "dynamicToolCall") {
    const tool = String(item.tool || item.server || "工具调用");
    return (
      <details className="timeline-marker tool-marker">
        <TimelineSummary icon={<Wrench size={14} />} title={compact(tool)} status={item.status} />
        <div className="marker-body">
          <JsonBlock value={item} />
        </div>
      </details>
    );
  }

  if (type === "contextCompaction") {
    return (
      <div className="static-marker context-note">
        <span className="marker-title">上下文已压缩</span>
      </div>
    );
  }

  return (
    <details className="timeline-marker unknown-item">
      <TimelineSummary icon={<Wrench size={14} />} title={type} status={item.status} />
      <div className="marker-body"><JsonBlock value={item} /></div>
    </details>
  );
});
