import { useEffect } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileText, LoaderCircle, X } from "lucide-react";
import type { WorkspaceFileContent } from "@codex-remote/protocol";
import { CopyButton } from "./CopyButton";

type FilePreviewModalProps = {
  path: string;
  loading: boolean;
  error: string;
  file: WorkspaceFileContent | null;
  onClose: () => void;
};

function formatSize(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function FilePreviewModal({
  path,
  loading,
  error,
  file,
  onClose,
}: FilePreviewModalProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="modal-card file-preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label="文件预览"
      >
        <header className="modal-head">
          <div className="file-preview-title">
            <div className="eyebrow"><FileText size={13} /> CONNECTOR FILE</div>
            <h2>{file?.name || path.split("/").pop() || "文件预览"}</h2>
            <p title={path}>{file?.path || path}</p>
          </div>
          <div className="file-preview-actions">
            {file ? <CopyButton text={file.text} /> : null}
            <button className="icon-button" onClick={onClose} title="关闭" aria-label="关闭文件预览">
              <X size={19} />
            </button>
          </div>
        </header>

        <div className="file-preview-body">
          {loading ? (
            <div className="file-preview-state">
              <LoaderCircle size={20} className="spin" />
              正在从 Connector 读取文件…
            </div>
          ) : error ? (
            <div className="error-banner">{error}</div>
          ) : file ? (
            <>
              <div className="file-preview-meta">
                <span>{formatSize(file.size)}</span>
                <span>{file.mimeType}</span>
                {file.truncated ? <span className="warning">内容过大，仅显示前 2 MB</span> : null}
              </div>
              {file.mimeType === "text/markdown" ? (
                <article className="markdown-body file-preview-markdown">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{file.text}</ReactMarkdown>
                </article>
              ) : file.mimeType === "text/html" ? (
                <iframe
                  className="file-preview-html"
                  title={file.name}
                  sandbox="allow-scripts"
                  srcDoc={file.text}
                />
              ) : (
                <pre className="file-preview-text">{file.text}</pre>
              )}
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
