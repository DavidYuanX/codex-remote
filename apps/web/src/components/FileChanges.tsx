import { FileText, X } from "lucide-react";
import type { CodexItemEntry } from "@codex-remote/protocol";
import { classNames } from "../utils";

export type FileChangeGroup = {
  path: string;
  kind: string;
  additions: number;
  deletions: number;
  diffs: string[];
};

export type FileChangeSummary = {
  groups: FileChangeGroup[];
  additions: number;
  deletions: number;
};

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function latestTurn(items: CodexItemEntry[]): string {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const turnId = String(items[index].turnId || "");
    if (turnId === "local") return "";
    if (turnId) return turnId;
  }
  return "";
}

export function summarizeLatestChanges(items: CodexItemEntry[]): FileChangeSummary | null {
  const turnId = latestTurn(items);
  if (!turnId) return null;

  const groups = new Map<string, FileChangeGroup>();
  let changeIndex = 0;
  for (const entry of items) {
    if (entry.turnId !== turnId || entry.item?.type !== "fileChange") continue;
    const changes = Array.isArray(entry.item.changes) ? entry.item.changes : [];
    for (const raw of changes) {
      if (!raw || typeof raw !== "object") continue;
      const change = raw as Record<string, unknown>;
      const diff = String(change.diff || "");
      const path = String(change.path || `Changed file ${changeIndex + 1}`);
      const key = path || `changed-file-${changeIndex}`;
      changeIndex += 1;
      const counts = countDiffLines(diff);
      const existing = groups.get(key);
      if (existing) {
        existing.additions += counts.additions;
        existing.deletions += counts.deletions;
        if (diff) existing.diffs.push(diff);
        if (!existing.kind && change.kind) existing.kind = String(change.kind);
      } else {
        groups.set(key, {
          path,
          kind: String(change.kind || ""),
          additions: counts.additions,
          deletions: counts.deletions,
          diffs: diff ? [diff] : [],
        });
      }
    }
  }

  const values = [...groups.values()];
  if (values.length === 0) return null;
  return {
    groups: values,
    additions: values.reduce((total, group) => total + group.additions, 0),
    deletions: values.reduce((total, group) => total + group.deletions, 0),
  };
}

export function ChangeSummaryPill({
  summary,
  onReview,
}: {
  summary: FileChangeSummary;
  onReview: () => void;
}) {
  return (
    <button
      type="button"
      className="change-summary-pill"
      onClick={onReview}
      title="查看本轮文件变更"
    >
      <span>{summary.groups.length} files changed</span>
      <span className="change-additions">+{summary.additions}</span>
      <span className="change-deletions">-{summary.deletions}</span>
      <span className="change-review-chip">Review</span>
    </button>
  );
}

export function FileChangesSheet({
  summary,
  onClose,
}: {
  summary: FileChangeSummary;
  onClose: () => void;
}) {
  return (
    <div
      className="runtime-sheet-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="runtime-sheet file-review-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="文件变更"
      >
        <div className="runtime-sheet-grip" />
        <header className="runtime-sheet-head">
          <div>
            <h2>Changes</h2>
            <p>
              {summary.groups.length} files changed
              <span className="change-additions"> +{summary.additions}</span>
              <span className="change-deletions"> -{summary.deletions}</span>
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭">
            <X size={18} />
          </button>
        </header>
        <div className="runtime-sheet-body file-review-body">
          {summary.groups.map((group) => (
            <details className="review-file" key={group.path}>
              <summary>
                <FileText size={14} />
                <span className="review-file-path">{group.path}</span>
                <span className="review-file-stats">
                  <span className="change-additions">+{group.additions}</span>
                  <span className="change-deletions">-{group.deletions}</span>
                </span>
              </summary>
              {group.diffs.length > 0 ? (
                group.diffs.map((diff, index) => (
                  <pre
                    className={classNames("code-block", "diff-block", "review-diff")}
                    key={`${group.path}-${index}`}
                  >
                    {diff}
                  </pre>
                ))
              ) : (
                <div className="review-empty">该文件没有可显示的 diff。</div>
              )}
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
