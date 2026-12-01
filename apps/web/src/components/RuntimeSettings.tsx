import { useCallback, useEffect, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  Gauge,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  PermissionMode,
  RuntimeCatalog,
  RuntimeModel,
} from "@codex-remote/protocol";
import type { useRelay } from "../useRelay";

export const PERMISSION_OPTIONS: ReadonlyArray<{
  id: PermissionMode;
  label: string;
  description: string;
}> = [
  {
    id: "request-approval",
    label: "请求批准",
    description: "执行命令或修改文件前等待你确认",
  },
  {
    id: "auto-review",
    label: "Auto review",
    description: "由 Codex 自动审查风险，仅必要时询问你",
  },
  {
    id: "full-access",
    label: "完全访问权限",
    description: "跳过沙箱和审批，可直接访问工作区外内容",
  },
];

const EFFORT_LABELS: Record<string, string> = {
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "很高",
  max: "最高",
  ultra: "Ultra",
};

export function permissionLabel(mode: PermissionMode): string {
  return PERMISSION_OPTIONS.find((option) => option.id === mode)?.label || "Auto review";
}

export function effortLabel(effort: string | null | undefined): string {
  if (!effort) return "";
  return EFFORT_LABELS[effort.toLowerCase()] || effort;
}

export function modelLabel(
  catalog: RuntimeCatalog | null,
  modelId: string,
): string {
  return (
    catalog?.models.find((model) => model.id === modelId)?.displayName ||
    modelId ||
    "默认模型"
  );
}

export function defaultEffortFor(model: RuntimeModel | null | undefined): string {
  if (!model) return "";
  if (
    model.defaultReasoningEffort &&
    model.reasoningEfforts.some((effort) => effort.id === model.defaultReasoningEffort)
  ) {
    return model.defaultReasoningEffort;
  }
  return model.reasoningEfforts[0]?.id || "";
}

export function modelSupportsImages(model: RuntimeModel | null | undefined): boolean {
  return Boolean(model?.inputModalities.includes("image"));
}

export function useRuntimeCatalog(
  relay: ReturnType<typeof useRelay>,
  deviceId: string,
  modelProvider?: string,
) {
  const [result, setResult] = useState<{
    key: string;
    catalog: RuntimeCatalog | null;
    error: string;
  } | null>(null);
  const [requestKey, setRequestKey] = useState(0);
  const key = JSON.stringify([deviceId, modelProvider, requestKey]);

  useEffect(() => {
    if (!deviceId) return;
    let cancelled = false;
    void relay
      .sendRequest<RuntimeCatalog>("runtime.catalog", { modelProvider }, deviceId)
      .then((catalog) => {
        if (cancelled) return;
        setResult({ key, catalog, error: "" });
      })
      .catch((failure) => {
        if (cancelled) return;
        setResult({ key, catalog: null, error: failure instanceof Error ? failure.message : String(failure) });
      });
    return () => {
      cancelled = true;
    };
  }, [deviceId, modelProvider, key, relay.sendRequest]);

  const reload = useCallback(() => setRequestKey((value) => value + 1), []);
  const current = deviceId && result?.key === key ? result : null;
  return { catalog: current?.catalog || null, loading: Boolean(deviceId && !current), error: current?.error || "", reload };
}

type RuntimeSettingsBarProps = {
  catalog: RuntimeCatalog | null;
  catalogLoading: boolean;
  catalogError: string;
  modelId: string;
  effortId: string;
  permissionMode: PermissionMode;
  running: boolean;
  onModelChange: (modelId: string, effortId: string) => void;
  onEffortChange: (effortId: string) => void;
  onPermissionChange: (permissionMode: PermissionMode) => void;
  onReloadCatalog: () => void;
};

type RuntimeSheetMode = "model" | "effort" | "permission" | null;

export function RuntimeSettingsBar({
  catalog,
  catalogLoading,
  catalogError,
  modelId,
  effortId,
  permissionMode,
  running,
  onModelChange,
  onEffortChange,
  onPermissionChange,
  onReloadCatalog,
}: RuntimeSettingsBarProps) {
  const [sheet, setSheet] = useState<RuntimeSheetMode>(null);
  const selectedModel = modelId || catalog?.defaultModel || "";
  const displayModel = catalogLoading && !catalog
    ? "读取模型…"
    : modelLabel(catalog, selectedModel);
  const displayEffort = effortId ? effortLabel(effortId) : "默认";

  return (
    <>
      <div className="runtime-inline-controls" aria-label="会话运行设置">
        <button
          type="button"
          className="runtime-inline-button runtime-inline-permission"
          onClick={() => setSheet("permission")}
          title="选择审批权限"
          aria-haspopup="dialog"
          aria-expanded={sheet === "permission"}
        >
          <span className={`permission-dot permission-${permissionMode}`} />
          <span>{permissionLabel(permissionMode)}</span>
          <ChevronDown size={13} className="runtime-inline-chevron" />
        </button>
        <button
          type="button"
          className="runtime-inline-button runtime-inline-effort"
          onClick={() => setSheet("effort")}
          title="选择推理强度"
          aria-haspopup="dialog"
          aria-expanded={sheet === "effort"}
        >
          <span>{displayEffort}</span>
        </button>
        <button
          type="button"
          className="runtime-inline-button runtime-inline-model"
          onClick={() => setSheet("model")}
          title="选择模型"
          aria-haspopup="dialog"
          aria-expanded={sheet === "model"}
        >
          <span>{displayModel}</span>
          <ChevronDown size={13} className="runtime-inline-chevron" />
        </button>
      </div>

      <RuntimeSettingsSheet
        mode={sheet}
        onClose={() => setSheet(null)}
        catalog={catalog}
        catalogLoading={catalogLoading}
        catalogError={catalogError}
        modelId={selectedModel}
        effortId={effortId}
        permissionMode={permissionMode}
        running={running}
        onModelChange={onModelChange}
        onEffortChange={onEffortChange}
        onPermissionChange={(mode) => {
          onPermissionChange(mode);
          setSheet(null);
        }}
        onReloadCatalog={onReloadCatalog}
      />
    </>
  );
}

function RuntimeSettingsSheet({
  mode,
  onClose,
  catalog,
  catalogLoading,
  catalogError,
  modelId,
  effortId,
  permissionMode,
  running,
  onModelChange,
  onEffortChange,
  onPermissionChange,
  onReloadCatalog,
}: {
  mode: RuntimeSheetMode;
  onClose: () => void;
  catalog: RuntimeCatalog | null;
  catalogLoading: boolean;
  catalogError: string;
  modelId: string;
  effortId: string;
  permissionMode: PermissionMode;
  running: boolean;
  onModelChange: (modelId: string, effortId: string) => void;
  onEffortChange: (effortId: string) => void;
  onPermissionChange: (permissionMode: PermissionMode) => void;
  onReloadCatalog: () => void;
}) {
  if (!mode) return null;
  const selectedModel = catalog?.models.find((model) => model.id === modelId) || null;
  const title =
    mode === "model" ? "模型" : mode === "effort" ? "推理强度" : "审批权限";
  const description =
    mode === "model"
      ? "选择下一轮使用的模型。"
      : mode === "effort"
        ? "选择当前模型使用的思考强度。"
        : "控制 Codex 执行命令和修改文件时需要多少确认。";

  return (
    <div
      className="runtime-sheet-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="runtime-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="runtime-sheet-grip" />
        <header className="runtime-sheet-head">
          <div>
            <h2>{title}</h2>
            <p>{description}</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} title="关闭">
            <X size={18} />
          </button>
        </header>

        {running ? (
          <div className="runtime-sheet-note">当前任务运行中，新的选择将在下一轮生效。</div>
        ) : null}

        {mode === "model" ? (
          catalog ? (
            <div className="runtime-sheet-body">
              <div className="runtime-section-title"><Bot size={15} /> 模型</div>
              <div className="runtime-option-list">
                {catalog.models.map((model) => {
                  const selected = model.id === modelId;
                  return (
                    <button
                      key={model.id}
                      type="button"
                      className={selected ? "runtime-option selected" : "runtime-option"}
                      onClick={() => {
                        onModelChange(model.id, defaultEffortFor(model));
                        onClose();
                      }}
                      aria-pressed={selected}
                    >
                      <Check size={16} className="runtime-option-check" />
                      <span className="runtime-option-copy">
                        <span className="runtime-option-title">
                          {model.displayName}
                          {model.isDefault ? <span className="runtime-badge">默认</span> : null}
                          {modelSupportsImages(model) ? (
                            <span className="runtime-badge image-badge">图片</span>
                          ) : null}
                        </span>
                        {model.description ? (
                          <span className="runtime-option-description">{model.description}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <RuntimeCatalogState
              loading={catalogLoading}
              error={catalogError}
              onReload={onReloadCatalog}
            />
          )
        ) : mode === "effort" ? (
          selectedModel && selectedModel.reasoningEfforts.length > 0 ? (
            <div className="runtime-sheet-body">
              <div className="runtime-section-title"><Gauge size={15} /> {selectedModel.displayName}</div>
              <div className="runtime-option-list">
                {selectedModel.reasoningEfforts.map((effort) => {
                  const selected = effort.id === effortId;
                  return (
                    <button
                      key={effort.id}
                      type="button"
                      className={selected ? "runtime-option selected" : "runtime-option"}
                      onClick={() => {
                        onEffortChange(effort.id);
                        onClose();
                      }}
                      aria-pressed={selected}
                    >
                      <Check size={16} className="runtime-option-check" />
                      <span className="runtime-option-copy">
                        <span className="runtime-option-title">{effortLabel(effort.id)}</span>
                        {effort.description ? (
                          <span className="runtime-option-description">{effort.description}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <RuntimeCatalogState
              loading={catalogLoading}
              error={catalogError || (selectedModel ? "当前模型没有可选的推理强度" : "")}
              onReload={onReloadCatalog}
            />
          )
        ) : (
          <div className="runtime-sheet-body">
            <div className="runtime-section-title"><ShieldCheck size={15} /> 审批模式</div>
            <div className="runtime-option-list">
              {PERMISSION_OPTIONS.map((option) => {
                const selected = option.id === permissionMode;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={selected ? "runtime-option selected" : "runtime-option"}
                    onClick={() => {
                      onPermissionChange(option.id);
                      onClose();
                    }}
                    aria-pressed={selected}
                  >
                    <Check size={16} className="runtime-option-check" />
                    <span className="runtime-option-copy">
                      <span className="runtime-option-title">{option.label}</span>
                      <span className="runtime-option-description">{option.description}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {permissionMode === "full-access" ? (
              <div className="runtime-warning">
                完全访问权限会跳过工作区沙箱与审批，仅建议在当前主机和仓库都可信时使用。
              </div>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

function RuntimeCatalogState({
  loading,
  error,
  onReload,
}: {
  loading: boolean;
  error: string;
  onReload: () => void;
}) {
  return (
    <div className="runtime-catalog-state">
      {loading ? <LoaderCircle size={18} className="spin" /> : null}
      <span>
        {loading ? "正在从工作机读取模型目录…" : error || "工作机没有返回可选模型"}
      </span>
      {!loading && error ? (
        <button type="button" className="link-button" onClick={onReload}>
          <RefreshCw size={13} /> 重试
        </button>
      ) : null}
    </div>
  );
}

export function RuntimeSettingsFields({
  catalog,
  loading,
  error,
  modelId,
  effortId,
  permissionMode,
  onModelChange,
  onEffortChange,
  onPermissionChange,
  onReload,
}: {
  catalog: RuntimeCatalog | null;
  loading: boolean;
  error: string;
  modelId: string;
  effortId: string;
  permissionMode: PermissionMode;
  onModelChange: (modelId: string, effortId: string) => void;
  onEffortChange: (effortId: string) => void;
  onPermissionChange: (permissionMode: PermissionMode) => void;
  onReload: () => void;
}) {
  const selectedModel = catalog?.models.find((model) => model.id === modelId) || null;
  return (
    <div className="runtime-form-grid">
      <label className="field">
        <span>模型</span>
        <select
          value={modelId}
          disabled={loading || !catalog?.models.length}
          onChange={(event) => {
            const model = catalog?.models.find((entry) => entry.id === event.target.value);
            onModelChange(event.target.value, defaultEffortFor(model));
          }}
        >
          {loading ? <option value="">正在读取模型…</option> : null}
          {!loading && !catalog?.models.length ? <option value="">使用工作机默认模型</option> : null}
          {catalog?.models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.displayName}{model.isDefault ? "（默认）" : ""}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>推理强度</span>
        <select
          value={effortId}
          disabled={!selectedModel?.reasoningEfforts.length}
          onChange={(event) => onEffortChange(event.target.value)}
        >
          {!selectedModel?.reasoningEfforts.length ? <option value="">默认</option> : null}
          {selectedModel?.reasoningEfforts.map((effort) => (
            <option key={effort.id} value={effort.id}>{effortLabel(effort.id)}</option>
          ))}
        </select>
      </label>
      <label className="field runtime-form-wide">
        <span>审批权限</span>
        <select
          value={permissionMode}
          onChange={(event) => onPermissionChange(event.target.value as PermissionMode)}
        >
          {PERMISSION_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>{option.label}</option>
          ))}
        </select>
      </label>
      {error ? (
        <div className="runtime-catalog-error runtime-form-wide">
          <span>{error}</span>
          <button type="button" className="link-button" onClick={onReload}>
            <RefreshCw size={13} /> 重试
          </button>
        </div>
      ) : null}
    </div>
  );
}
