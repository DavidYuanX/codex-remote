import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  KeyRound,
  LoaderCircle,
  Plus,
  Save,
  Server,
  Trash2,
  X,
} from "lucide-react";
import type {
  ClientRequestMethod,
  ManagedModel,
  ManagedModelConfig,
  ManagedModelConfigInput,
  ManagedProviderInput,
  RuntimeModel,
} from "@codex-remote/protocol";
import { classNames } from "../utils";

type ModelConfigDialogProps = {
  deviceId: string;
  config: ManagedModelConfig;
  runtimeModels: RuntimeModel[];
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onClose: () => void;
  onSaved: (config: ManagedModelConfig) => void;
};

type DraftProvider = ManagedProviderInput & {
  draftKey: string;
  apiKeyConfigured: boolean;
};

type Draft = Omit<ManagedModelConfigInput, "providers"> & {
  providers: DraftProvider[];
};

const DEFAULT_EFFORTS = [
  { id: "low", description: "更快，适合简单任务" },
  { id: "medium", description: "速度与推理能力平衡" },
  { id: "high", description: "更深入处理复杂问题" },
  { id: "max", description: "最高推理强度" },
];

function newModel(): ManagedModel {
  return {
    id: "",
    displayName: "",
    description: "",
    contextWindow: 131_072,
    maxContextWindow: 131_072,
    inputModalities: ["text"],
    defaultReasoningEffort: "high",
    reasoningEfforts: DEFAULT_EFFORTS.map((effort) => ({ ...effort })),
  };
}

function uniqueProviderId(providers: ManagedProviderInput[]): string {
  let index = providers.length + 1;
  while (providers.some((provider) => provider.id === `provider-${index}`)) index += 1;
  return `provider-${index}`;
}

function newProvider(providers: ManagedProviderInput[]): DraftProvider {
  const id = uniqueProviderId(providers);
  return {
    draftKey: id,
    id,
    name: "新 Provider",
    baseUrl: "https://api.example.com/v1",
    wireApi: "responses",
    envKey: `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`,
    apiKey: "",
    clearApiKey: false,
    apiKeyConfigured: false,
    models: [newModel()],
  };
}

function toDraft(config: ManagedModelConfig): Draft {
  return {
    enabled: config.enabled,
    activeProviderId: config.activeProviderId,
    activeModelId: config.activeModelId,
    providers: config.providers.map<DraftProvider>((provider) => ({
      draftKey: provider.id,
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      wireApi: provider.wireApi,
      envKey: provider.envKey,
      apiKey: "",
      clearApiKey: false,
      apiKeyConfigured: provider.apiKeyConfigured,
      models: provider.models.map((model) => ({
        ...model,
        inputModalities: [...model.inputModalities],
        reasoningEfforts: model.reasoningEfforts.map((effort) => ({ ...effort })),
      })),
    })),
  };
}

function nativeProviderId(
  providerId: string | null,
  providerName: string | null,
  providers: ManagedProviderInput[],
): string {
  const base = (providerId || providerName || "native-provider")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "native-provider";
  let candidate = /^[a-z0-9]/i.test(base) ? base : `provider-${base}`;
  let suffix = 2;
  while (providers.some((provider) => provider.id === candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function managedModelFromRuntime(
  runtime: RuntimeModel | undefined,
  modelId: string,
): ManagedModel {
  if (!runtime) {
    return {
      ...newModel(),
      id: modelId,
      displayName: modelId,
      description: "从工作机当前 Codex 配置导入",
    };
  }
  return {
    id: runtime.id,
    displayName: runtime.displayName || runtime.id,
    description: runtime.description || "",
    contextWindow: runtime.contextWindow || 131_072,
    maxContextWindow: runtime.maxContextWindow || runtime.contextWindow || 131_072,
    inputModalities: runtime.inputModalities.filter((value) => value === "text" || value === "image") as Array<"text" | "image">,
    defaultReasoningEffort: runtime.defaultReasoningEffort,
    reasoningEfforts: runtime.reasoningEfforts.map((effort) => ({
      id: effort.id,
      description: effort.description || null,
    })),
  };
}

export function ModelConfigDialog({
  deviceId,
  config,
  runtimeModels,
  sendRequest,
  onClose,
  onSaved,
}: ModelConfigDialogProps) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(config));
  const [selectedProviderKey, setSelectedProviderKey] = useState(
    config.activeProviderId || config.providers[0]?.id || "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(toDraft(config));
    setSelectedProviderKey(config.activeProviderId || config.providers[0]?.id || "");
    setError("");
  }, [config]);

  const selectedProvider = useMemo(
    () => draft.providers.find((provider) => provider.draftKey === selectedProviderKey) || null,
    [draft.providers, selectedProviderKey],
  );

  function updateProvider(
    providerKey: string,
    update: (provider: DraftProvider) => DraftProvider,
  ): void {
    setDraft((previous) => ({
      ...previous,
      providers: previous.providers.map((provider) =>
        provider.draftKey === providerKey ? update(provider) : provider,
      ),
    }));
  }

  function updateModel(modelIndex: number, next: ManagedModel): void {
    if (!selectedProvider) return;
    updateProvider(selectedProvider.draftKey, (provider) => ({
      ...provider,
      models: provider.models.map((model, index) => (index === modelIndex ? next : model)),
    }));
  }

  function updateProviderId(providerKey: string, nextId: string): void {
    setDraft((previous) => ({
      ...previous,
      providers: previous.providers.map((provider) =>
        provider.draftKey === providerKey ? { ...provider, id: nextId } : provider,
      ),
      activeProviderId:
        previous.providers.some(
          (provider) =>
            provider.draftKey === providerKey && provider.id === previous.activeProviderId,
        )
          ? nextId
          : previous.activeProviderId,
    }));
  }

  function updateModelId(modelIndex: number, nextId: string): void {
    if (!selectedProvider) return;
    const previousId = selectedProvider.models[modelIndex]?.id || "";
    setDraft((previous) => ({
      ...previous,
      providers: previous.providers.map((provider) =>
        provider.draftKey === selectedProvider.draftKey
          ? {
              ...provider,
              models: provider.models.map((model, index) =>
                index === modelIndex ? { ...model, id: nextId } : model,
              ),
            }
          : provider,
      ),
      activeModelId:
        previous.activeProviderId === selectedProvider.id &&
        (previous.activeModelId === previousId || !previous.activeModelId) &&
        nextId.trim()
          ? nextId
          : previous.activeModelId,
    }));
  }

  function addProvider(): void {
    const provider = newProvider(draft.providers);
    setDraft((previous) => ({
      ...previous,
      providers: [...previous.providers, provider],
      activeProviderId: previous.activeProviderId || provider.id,
      activeModelId: previous.activeModelId || null,
    }));
    setSelectedProviderKey(provider.draftKey);
  }

  function importNativeConfig(): void {
    const native = config.native;
    if (!native?.model) {
      setError("当前工作机没有可导入的模型配置。");
      return;
    }
    const id = nativeProviderId(native.providerId, native.providerName, draft.providers);
    const runtime = runtimeModels.find((model) => model.id === native.model);
    const importedModel = managedModelFromRuntime(runtime, native.model);
    const provider: DraftProvider = {
      draftKey: id,
      id,
      name: native.providerName || native.providerId || "当前 Provider",
      baseUrl: native.baseUrl || "",
      wireApi: native.wireApi === "chat" ? "chat" : "responses",
      envKey: native.envKey || `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`,
      apiKey: "",
      clearApiKey: false,
      apiKeyConfigured: native.apiKeyConfigured,
      models: [importedModel],
    };
    setDraft((previous) => ({
      ...previous,
      providers: [...previous.providers, provider],
      activeProviderId: provider.id,
      activeModelId: importedModel.id,
    }));
    setSelectedProviderKey(provider.draftKey);
    setError("");
  }

  function removeProvider(providerKey: string): void {
    const provider = draft.providers.find((candidate) => candidate.draftKey === providerKey);
    if (!provider || !window.confirm(`删除 Provider「${provider.name || provider.id}」？`)) return;
    const providers = draft.providers.filter((candidate) => candidate.draftKey !== providerKey);
    const nextProvider = providers[0] || null;
    setDraft((previous) => ({
      ...previous,
      providers,
      activeProviderId:
        previous.activeProviderId === provider.id
          ? nextProvider?.id || null
          : previous.activeProviderId,
      activeModelId:
        previous.activeProviderId === provider.id
          ? nextProvider?.models[0]?.id || null
          : previous.activeModelId,
    }));
    setSelectedProviderKey(nextProvider?.draftKey || "");
  }

  function activateProvider(provider: DraftProvider): void {
    if (
      provider.id !== draft.activeProviderId &&
      !window.confirm(
        "将此供应商设为新会话的默认选项？",
      )
    ) {
      return;
    }
    setDraft((previous) => ({
      ...previous,
      activeProviderId: provider.id,
      activeModelId:
        provider.models.some((model) => model.id === previous.activeModelId)
          ? previous.activeModelId
          : provider.models[0]?.id || null,
    }));
  }

  function activateModel(model: ManagedModel): void {
    if (!selectedProvider || !model.id.trim()) return;
    setDraft((previous) => ({
      ...previous,
      activeProviderId: selectedProvider.id,
      activeModelId: model.id,
    }));
  }

  function addModel(): void {
    if (!selectedProvider) return;
    updateProvider(selectedProvider.draftKey, (provider) => ({
      ...provider,
      models: [...provider.models, newModel()],
    }));
  }

  function removeModel(modelIndex: number): void {
    if (!selectedProvider) return;
    const model = selectedProvider.models[modelIndex];
    if (!model || !window.confirm(`删除模型「${model.displayName || model.id}」？`)) return;
    const models = selectedProvider.models.filter((_, index) => index !== modelIndex);
    updateProvider(selectedProvider.draftKey, (provider) => ({ ...provider, models }));
    setDraft((previous) => ({
      ...previous,
      activeModelId:
        previous.activeProviderId === selectedProvider.id &&
        previous.activeModelId === model.id
          ? models[0]?.id || null
          : previous.activeModelId,
    }));
  }

  async function save(): Promise<void> {
    if (saving) return;
    setError("");
    if (draft.enabled) {
      const provider = draft.providers.find(
        (candidate) => candidate.id === draft.activeProviderId,
      );
      if (!provider) {
        setError("启用托管配置前，请选择一个默认供应商。");
        return;
      }
      if (!provider.models.some((model) => model.id === draft.activeModelId)) {
        setError("请选择一个默认模型。");
        return;
      }
    }
    setSaving(true);
    try {
      const payload: ManagedModelConfigInput = {
        ...draft,
        providers: draft.providers.map((provider) => ({
          id: provider.id,
          name: provider.name,
          baseUrl: provider.baseUrl,
          wireApi: provider.wireApi,
          envKey: provider.envKey,
          apiKey: provider.apiKey?.trim() || undefined,
          clearApiKey: provider.clearApiKey || undefined,
          models: provider.models,
        })),
      };
      const saved = await sendRequest<ManagedModelConfig>(
        "model.config.save",
        payload as unknown as Record<string, unknown>,
        deviceId,
      );
      onSaved(saved);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop model-config-backdrop" role="presentation">
      <section className="modal-card model-config-dialog" role="dialog" aria-modal="true" aria-labelledby="model-config-title">
        <header className="modal-head">
          <div>
            <h2 id="model-config-title">配置模型</h2>
            <p>保存后会重启当前工作机的 Codex app-server，并优先使用这里的托管配置。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} disabled={saving} aria-label="关闭">
            <X size={18} />
          </button>
        </header>

        <div className="model-config-body">
          <div className="model-config-notice">
            <AlertTriangle size={17} />
            <div>
              <strong>重启会中断正在运行的 Codex 任务</strong>
              <span>
                原 <code>~/.codex/config.toml</code> 不会被改写；托管配置与 API Key 仅保存在工作机的
                0600 文件中。保存前会自动备份上一版配置。
                <br />
                默认供应商用于预填新会话。已有会话会沿用各自的供应商。
              </span>
            </div>
          </div>

          <label className="model-config-toggle">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(event) =>
                setDraft((previous) => ({ ...previous, enabled: event.target.checked }))
              }
            />
            <span>
              <strong>启用 Codex Remote 托管配置</strong>
              <small>关闭后重新使用工作机自己的 `~/.codex/config.toml`。</small>
            </span>
          </label>

          {config.native ? (
            <div className="model-native-config">
              <div className="model-native-config-main">
                <span>当前工作机配置</span>
                <strong>{config.native.model || "未设置模型"}</strong>
                <small>
                  {config.native.providerName || config.native.providerId || "未命名 Provider"}
                  {config.native.baseUrl ? ` · ${config.native.baseUrl}` : ""}
                  {config.native.envKey
                    ? ` · ${config.native.envKey}${config.native.apiKeyConfigured ? " 已设置" : " 未设置"}`
                    : ""}
                </small>
              </div>
              <button
                type="button"
                className="button secondary compact"
                onClick={importNativeConfig}
                disabled={!config.native.model}
              >
                <Plus size={14} /> 导入为托管 Provider
              </button>
            </div>
          ) : null}

          <div className="model-config-layout">
            <aside className="model-provider-sidebar">
              <div className="model-provider-sidebar-head">
                <span>Providers</span>
                <button type="button" className="icon-button" onClick={addProvider} title="新增 Provider">
                  <Plus size={15} />
                </button>
              </div>
              {draft.providers.length === 0 ? (
                <button type="button" className="model-provider-empty" onClick={addProvider}>
                  <Plus size={18} />
                  <span>添加第一个 Provider</span>
                </button>
              ) : (
                <div className="model-provider-list">
                  {draft.providers.map((provider) => (
                    <button
                      key={provider.draftKey}
                      type="button"
                      className={classNames(
                        "model-provider-item",
                        provider.draftKey === selectedProviderKey && "is-selected",
                      )}
                      onClick={() => setSelectedProviderKey(provider.draftKey)}
                    >
                      <Server size={15} />
                      <span>
                        <strong>{provider.name || "未命名 Provider"}</strong>
                        <small>{provider.id || "缺少 ID"}</small>
                      </span>
                      {provider.id === draft.activeProviderId ? <Check size={14} /> : null}
                    </button>
                  ))}
                </div>
              )}
            </aside>

            <div className="model-provider-editor">
              {!selectedProvider ? (
                <div className="model-config-empty">
                  <Server size={28} />
                  <strong>先添加一个 Provider</strong>
                  <p>Provider 包含接口地址、鉴权方式和一组可用模型。</p>
                </div>
              ) : (
                <>
                  <div className="model-provider-editor-head">
                    <div>
                      <span>正在编辑</span>
                      <strong>{selectedProvider.name || "未命名 Provider"}</strong>
                    </div>
                    <div className="model-provider-actions">
                      <button
                        type="button"
                        className={classNames(
                          "button secondary compact",
                          selectedProvider.id === draft.activeProviderId && "is-active",
                        )}
                        onClick={() => activateProvider(selectedProvider)}
                      >
                        <Check size={14} />
                        {selectedProvider.id === draft.activeProviderId ? "默认供应商" : "设为默认"}
                      </button>
                      <button
                        type="button"
                        className="icon-button danger"
                        onClick={() => removeProvider(selectedProvider.draftKey)}
                        title="删除 Provider"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>

                  <div className="model-config-fields">
                    <label className="field">
                      <span>Provider ID</span>
                      <input
                        value={selectedProvider.id}
                        onChange={(event) =>
                          updateProviderId(selectedProvider.draftKey, event.target.value)
                        }
                        placeholder="deepseek"
                      />
                      <small>只用字母、数字、短横线和下划线；修改后用作 Codex 的 provider 标识。</small>
                    </label>
                    <label className="field">
                      <span>显示名称</span>
                      <input
                        value={selectedProvider.name}
                        onChange={(event) =>
                          updateProvider(selectedProvider.draftKey, (provider) => ({
                            ...provider,
                            name: event.target.value,
                          }))
                        }
                        placeholder="DeepSeek"
                      />
                    </label>
                    <label className="field model-field-wide">
                      <span>Base URL</span>
                      <input
                        value={selectedProvider.baseUrl}
                        onChange={(event) =>
                          updateProvider(selectedProvider.draftKey, (provider) => ({
                            ...provider,
                            baseUrl: event.target.value,
                          }))
                        }
                        placeholder="https://api.deepseek.com/v1"
                      />
                    </label>
                    <label className="field">
                      <span>接口格式</span>
                      <select
                        value={selectedProvider.wireApi}
                        onChange={(event) =>
                          updateProvider(selectedProvider.draftKey, (provider) => ({
                            ...provider,
                            wireApi: event.target.value as "responses" | "chat",
                          }))
                        }
                      >
                        <option value="responses">Responses</option>
                        <option value="chat">Chat Completions</option>
                      </select>
                    </label>
                    <label className="field">
                      <span>API Key 环境变量名</span>
                      <input
                        value={selectedProvider.envKey}
                        onChange={(event) =>
                          updateProvider(selectedProvider.draftKey, (provider) => ({
                            ...provider,
                            envKey: event.target.value,
                          }))
                        }
                        placeholder="DEEPSEEK_API_KEY"
                      />
                    </label>
                    <label className="field model-field-wide">
                      <span>
                        API Key
                        <small>
                          远程 Provider 留空时读取工作机同名环境变量；CC Switch 本机路由可留空，
                          将自动使用 PROXY_MANAGED
                        </small>
                      </span>
                      <div className="model-secret-input">
                        <KeyRound size={15} />
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={selectedProvider.apiKey || ""}
                          onChange={(event) =>
                            updateProvider(selectedProvider.draftKey, (provider) => ({
                              ...provider,
                              apiKey: event.target.value,
                              clearApiKey: false,
                            }))
                          }
                          placeholder={
                            selectedProvider.apiKeyConfigured
                              ? "已配置，留空则不修改"
                              : "输入 API Key；CC Switch 本机路由可留空"
                          }
                        />
                        {selectedProvider.apiKeyConfigured ? (
                          <button
                            type="button"
                            className={classNames(
                              "model-clear-key",
                              selectedProvider.clearApiKey && "is-active",
                            )}
                            onClick={() =>
                              updateProvider(selectedProvider.draftKey, (provider) => ({
                                ...provider,
                                apiKey: "",
                                clearApiKey: !provider.clearApiKey,
                              }))
                            }
                          >
                            {selectedProvider.clearApiKey ? "将清除" : "清除已存 Key"}
                          </button>
                        ) : null}
                      </div>
                    </label>
                  </div>

                  <div className="model-list-head">
                    <div>
                      <strong>模型列表</strong>
                      <span>Codex 会用这些能力信息生成模型目录。</span>
                    </div>
                    <button type="button" className="button secondary compact" onClick={addModel}>
                      <Plus size={14} /> 新增模型
                    </button>
                  </div>

                  <div className="model-config-model-list">
                    {selectedProvider.models.map((model, modelIndex) => {
                      const effortText = model.reasoningEfforts.map((effort) => effort.id).join(", ");
                      return (
                        <article
                          key={`${model.id}-${modelIndex}`}
                          className={classNames(
                            "model-config-model",
                            draft.activeProviderId === selectedProvider.id &&
                              draft.activeModelId === model.id &&
                              "is-active",
                          )}
                        >
                          <header>
                            <button
                              type="button"
                              className={classNames(
                                "model-active-radio",
                                draft.activeProviderId === selectedProvider.id &&
                                  draft.activeModelId === model.id &&
                                  "is-active",
                              )}
                              onClick={() => activateModel(model)}
                              title="设为默认模型"
                            >
                              <span />
                            </button>
                            <div>
                              <strong>{model.displayName || model.id || "未命名模型"}</strong>
                              <small>{model.id || "缺少模型 ID"}</small>
                            </div>
                            <button
                              type="button"
                              className="icon-button danger"
                              onClick={() => removeModel(modelIndex)}
                              title="删除模型"
                            >
                              <Trash2 size={14} />
                            </button>
                          </header>

                          <div className="model-config-fields">
                            <label className="field">
                              <span>模型 ID</span>
                              <input
                                value={model.id}
                                onChange={(event) => updateModelId(modelIndex, event.target.value)}
                                placeholder="deepseek-chat"
                              />
                            </label>
                            <label className="field">
                              <span>显示名称</span>
                              <input
                                value={model.displayName}
                                onChange={(event) =>
                                  updateModel(modelIndex, {
                                    ...model,
                                    displayName: event.target.value,
                                  })
                                }
                                placeholder="DeepSeek Chat"
                              />
                            </label>
                            <label className="field model-field-wide">
                              <span>模型说明</span>
                              <input
                                value={model.description}
                                onChange={(event) =>
                                  updateModel(modelIndex, {
                                    ...model,
                                    description: event.target.value,
                                  })
                                }
                                placeholder="适合代码和日常任务"
                              />
                            </label>
                            <label className="field">
                              <span>上下文窗口</span>
                              <input
                                type="number"
                                min={1}
                                value={model.contextWindow}
                                onChange={(event) =>
                                  updateModel(modelIndex, {
                                    ...model,
                                    contextWindow: Number(event.target.value),
                                  })
                                }
                              />
                            </label>
                            <label className="field">
                              <span>最大上下文窗口</span>
                              <input
                                type="number"
                                min={1}
                                value={model.maxContextWindow}
                                onChange={(event) =>
                                  updateModel(modelIndex, {
                                    ...model,
                                    maxContextWindow: Number(event.target.value),
                                  })
                                }
                              />
                            </label>
                            <label className="field model-field-wide">
                              <span>推理档位 <small>逗号分隔；留空表示不支持推理档位</small></span>
                              <input
                                value={effortText}
                                onChange={(event) => {
                                  const efforts = event.target.value
                                    .split(",")
                                    .map((value) => value.trim())
                                    .filter(Boolean)
                                    .map((id) => {
                                      const existing = model.reasoningEfforts.find(
                                        (effort) => effort.id === id,
                                      );
                                      return existing || { id, description: id };
                                    });
                                  updateModel(modelIndex, {
                                    ...model,
                                    reasoningEfforts: efforts,
                                    defaultReasoningEffort:
                                      efforts.some(
                                        (effort) => effort.id === model.defaultReasoningEffort,
                                      )
                                        ? model.defaultReasoningEffort
                                        : efforts[0]?.id || null,
                                  });
                                }}
                                placeholder="low, medium, high"
                              />
                            </label>
                            <label className="field">
                              <span>默认推理档位</span>
                              <select
                                value={model.defaultReasoningEffort || ""}
                                onChange={(event) =>
                                  updateModel(modelIndex, {
                                    ...model,
                                    defaultReasoningEffort: event.target.value || null,
                                  })
                                }
                                disabled={model.reasoningEfforts.length === 0}
                              >
                                <option value="">无</option>
                                {model.reasoningEfforts.map((effort) => (
                                  <option key={effort.id} value={effort.id}>
                                    {effort.id}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <div className="field">
                              <span>输入能力</span>
                              <label className="model-modality-check">
                                <input type="checkbox" checked disabled />
                                <span>文本</span>
                              </label>
                              <label className="model-modality-check">
                                <input
                                  type="checkbox"
                                  checked={model.inputModalities.includes("image")}
                                  onChange={(event) =>
                                    updateModel(modelIndex, {
                                      ...model,
                                      inputModalities: event.target.checked
                                        ? ["text", "image"]
                                        : ["text"],
                                    })
                                  }
                                />
                                <span>图片输入</span>
                              </label>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>

          {error ? (
            <div className="model-config-error">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          ) : null}
        </div>

        <footer className="modal-actions model-config-actions">
          <button type="button" className="button secondary" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="button primary" onClick={() => void save()} disabled={saving}>
            {saving ? <LoaderCircle size={15} className="spin" /> : <Save size={15} />}
            {saving ? "保存并重启中" : "保存并重启 Codex"}
          </button>
        </footer>
      </section>
    </div>
  );
}
