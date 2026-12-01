import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Boxes,
  Brain,
  Check,
  Cpu,
  Image as ImageIcon,
  Laptop,
  LoaderCircle,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Star,
  TriangleAlert,
  WifiOff,
  X,
} from "lucide-react";
import type {
  ClientRequestMethod,
  DeviceSummary,
  ManagedModelConfig,
  RuntimeCatalog,
  RuntimeModel,
} from "@codex-remote/protocol";
import {
  clearPreferredModel,
  readFavoriteModels,
  readPreferredModel,
  toggleFavoriteModel,
  writePreferredModel,
  type PreferredModel,
} from "../modelPreferences";
import { classNames } from "../utils";
import { ModelConfigDialog } from "./ModelConfigDialog";
import { defaultEffortFor, effortLabel } from "./RuntimeSettings";

type ModelCenterViewProps = {
  devices: DeviceSummary[];
  initialDeviceId?: string | null;
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onBack: () => void;
};

function formatContextWindow(value: number | null | undefined): string {
  if (!value || value <= 0) return "";
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}K`;
  }
  return String(value);
}

function modelMatches(model: RuntimeModel, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [model.id, model.displayName, model.description]
    .some((value) => value.toLowerCase().includes(needle));
}

export function ModelCenterView({
  devices,
  initialDeviceId,
  sendRequest,
  onBack,
}: ModelCenterViewProps) {
  const fallbackDevice = useMemo(
    () =>
      devices.find((device) => device.id === initialDeviceId) ||
      devices.find((device) => device.online) ||
      devices[0],
    [devices, initialDeviceId],
  );
  const [deviceId, setDeviceId] = useState(() => fallbackDevice?.id || "");
  const [catalog, setCatalog] = useState<RuntimeCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState<string[]>([]);
  const [preferred, setPreferred] = useState<PreferredModel | null>(null);
  const [effortDrafts, setEffortDrafts] = useState<Record<string, string>>({});
  const [modelConfig, setModelConfig] = useState<ManagedModelConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState("");
  const [showModelConfig, setShowModelConfig] = useState(false);

  const selectedDevice = devices.find((device) => device.id === deviceId) || null;

  useEffect(() => {
    if (devices.some((device) => device.id === deviceId)) return;
    setDeviceId(fallbackDevice?.id || "");
  }, [deviceId, devices, fallbackDevice]);

  useEffect(() => {
    setCatalog(null);
    setError("");
    setQuery("");
    setFavorites(readFavoriteModels(deviceId));
    setPreferred(readPreferredModel(deviceId));
    setEffortDrafts({});
    setModelConfig(null);
    setConfigError("");
    setShowModelConfig(false);
  }, [deviceId]);

  const loadCatalog = useCallback(async () => {
    if (!deviceId) {
      setCatalog(null);
      setLoading(false);
      return;
    }
    if (!selectedDevice?.online) {
      setCatalog(null);
      setLoading(false);
      setError("");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await sendRequest<RuntimeCatalog>("runtime.catalog", {}, deviceId);
      setCatalog({
        ...result,
        models: Array.isArray(result.models) ? result.models : [],
      });
    } catch (requestError) {
      setCatalog(null);
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      setLoading(false);
    }
  }, [deviceId, selectedDevice?.online, sendRequest]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog, reloadKey]);

  const loadConfig = useCallback(async () => {
    if (!deviceId || !selectedDevice?.online) {
      setModelConfig(null);
      setConfigLoading(false);
      setConfigError("");
      return;
    }
    setConfigLoading(true);
    setConfigError("");
    try {
      setModelConfig(
        await sendRequest<ManagedModelConfig>("model.config.get", {}, deviceId),
      );
    } catch (requestError) {
      setConfigError(
        requestError instanceof Error ? requestError.message : String(requestError),
      );
    } finally {
      setConfigLoading(false);
    }
  }, [deviceId, selectedDevice?.online, sendRequest]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig, reloadKey]);

  useEffect(() => {
    if (!catalog) return;
    setEffortDrafts((previous) => {
      const next = { ...previous };
      for (const model of catalog.models) {
        const current = next[model.id];
        if (current && model.reasoningEfforts.some((effort) => effort.id === current)) {
          continue;
        }
        const savedEffort =
          preferred?.modelId === model.id &&
          model.reasoningEfforts.some((effort) => effort.id === preferred.reasoningEffort)
            ? preferred.reasoningEffort
            : null;
        next[model.id] = savedEffort || defaultEffortFor(model);
      }
      return next;
    });
  }, [catalog, preferred]);

  const visibleModels = useMemo(() => {
    if (!catalog) return [];
    return catalog.models.filter((model) => modelMatches(model, query));
  }, [catalog, query]);

  function choosePreferred(model: RuntimeModel): void {
    const effort =
      effortDrafts[model.id] ||
      (preferred?.modelId === model.id ? preferred.reasoningEffort : null) ||
      defaultEffortFor(model) ||
      null;
    setPreferred(writePreferredModel(deviceId, model.id, effort));
  }

  function removePreferred(): void {
    clearPreferredModel(deviceId);
    setPreferred(null);
  }

  function toggleFavorite(modelId: string): void {
    setFavorites(toggleFavoriteModel(deviceId, modelId));
  }

  const preferredModel = catalog?.models.find((model) => model.id === preferred?.modelId) || null;
  const preferredMissing = Boolean(preferred && catalog && !preferredModel);
  const activeProvider = modelConfig?.providers.find(
    (provider) => provider.id === modelConfig.activeProviderId,
  );
  const nativeConfig = modelConfig?.native;

  return (
    <section className="model-center-view" aria-label="模型中心">
      <header className="model-center-head">
        <button
          type="button"
          className="icon-button model-center-back"
          onClick={onBack}
          title="返回"
          aria-label="返回"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="model-center-title">
          <div className="model-center-eyebrow"><Boxes size={13} /> MODEL CENTER</div>
          <h1>模型中心</h1>
            <p>配置 Provider、模型能力与默认模型，并检查工作机实际可用的目录。</p>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={() => setReloadKey((value) => value + 1)}
          disabled={loading || !selectedDevice?.online}
          title="刷新模型目录"
          aria-label="刷新模型目录"
        >
          <RefreshCw size={17} className={loading ? "spin" : undefined} />
        </button>
      </header>

      <div className="model-center-scroll">
        <div className="model-center-toolbar">
          <label className="model-device-select">
            <span>设备</span>
            <select
              value={deviceId}
              onChange={(event) => setDeviceId(event.target.value)}
              disabled={devices.length === 0 || loading}
            >
              {devices.length === 0 ? <option value="">没有已配对设备</option> : null}
              {devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}{device.online ? " · 在线" : " · 离线"}
                </option>
              ))}
            </select>
          </label>
          <div className="model-center-toolbar-actions">
            <label className="model-search">
              <Search size={15} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索模型"
                aria-label="搜索模型"
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  title="清空搜索"
                  aria-label="清空搜索"
                >
                  <X size={13} />
                </button>
              ) : null}
            </label>
            <button
              type="button"
              className="button secondary model-config-open"
              onClick={() => setShowModelConfig(true)}
              disabled={!selectedDevice?.online || configLoading || !modelConfig}
              title={configError || "配置 Provider 和模型"}
            >
              {configLoading ? <LoaderCircle size={15} className="spin" /> : <Settings2 size={15} />}
              配置模型
            </button>
          </div>
        </div>

        {nativeConfig ? (
          <div className="model-native-summary">
            <span className="model-native-summary-icon"><Cpu size={17} /></span>
            <div>
              <span>当前工作机模型</span>
              <strong>{nativeConfig.model || "未设置模型"}</strong>
              <small>
                {nativeConfig.providerName || nativeConfig.providerId || "未命名 Provider"}
                {nativeConfig.baseUrl ? ` · ${nativeConfig.baseUrl}` : ""}
              </small>
            </div>
            {nativeConfig.apiKeyConfigured ? <span className="model-tag is-default">API Key 已就绪</span> : null}
          </div>
        ) : null}

        <div className="model-center-summary">
          <div className="model-summary-item">
            <span>当前设备</span>
            <strong>{selectedDevice?.name || "未选择"}</strong>
            <small className={classNames(selectedDevice?.online ? "online" : "offline")}>
              {selectedDevice?.online ? "在线，目录可刷新" : "离线，暂时无法读取目录"}
            </small>
          </div>
          <div className="model-summary-item">
            <span>可用模型</span>
            <strong>{catalog?.models.length ?? "—"}</strong>
            <small>{favorites.length} 个已收藏</small>
          </div>
          <div className="model-summary-item model-summary-preferred">
            <span>新会话首选</span>
            <strong>{preferredModel?.displayName || preferred?.modelId || "跟随工作机默认"}</strong>
            <small>
              {preferredModel
                ? effortLabel(
                    preferred?.reasoningEffort || defaultEffortFor(preferredModel),
                  )
                : preferredMissing
                  ? "已保存的模型当前不可用"
                  : "未设置浏览器偏好"}
            </small>
          </div>
          <div className="model-summary-item model-summary-config">
            <span>配置来源</span>
            <strong>
              {configLoading
                ? "读取中"
                : modelConfig?.enabled
                  ? "Codex Remote 托管"
                  : "工作机原配置"}
            </strong>
            <small>
              {modelConfig?.enabled
                ? `${activeProvider?.name || modelConfig.activeProviderId || "Provider"} · ${modelConfig.activeModelId || "未选模型"}`
                : nativeConfig
                  ? `${nativeConfig.providerName || nativeConfig.providerId || "Provider"} · ${nativeConfig.model || "未选模型"}`
                  : configError || "使用 ~/.codex/config.toml"}
            </small>
          </div>
        </div>

        <div className="model-center-note">
          {modelConfig?.enabled ? <ShieldCheck size={16} /> : <Brain size={16} />}
          <span>
            {modelConfig?.enabled
              ? "当前设备正在使用 Codex Remote 托管配置；保存配置会重启 app-server，但不会改写 "
              : "当前设备使用自己的 Codex 配置。可在“配置模型”中启用 Codex Remote 托管配置；启用不会改写 "}
            <code> ~/.codex/config.toml</code>。收藏和“新会话首选”仍只保存在这个浏览器。
          </span>
        </div>

        {configError ? (
          <div className="model-config-load-error">
            <TriangleAlert size={15} />
            <span>无法读取托管配置：{configError}</span>
            <button type="button" onClick={() => void loadConfig()}>重试</button>
          </div>
        ) : null}

        {loading ? (
          <div className="model-center-state">
            <LoaderCircle size={24} className="spin" />
            <strong>正在读取模型目录</strong>
            <p>通常只需要几秒；如果 Connector 刚重启，请稍后重试。</p>
          </div>
        ) : null}

        {!loading && devices.length === 0 ? (
          <div className="model-center-state">
            <Laptop size={26} />
            <strong>还没有已配对设备</strong>
            <p>先在设置中连接一台运行 Connector 的工作机。</p>
          </div>
        ) : null}

        {!loading && devices.length > 0 && !selectedDevice?.online ? (
          <div className="model-center-state">
            <WifiOff size={26} />
            <strong>设备离线</strong>
            <p>启动这台工作机上的 Connector 后，模型目录会自动恢复读取。</p>
            <button type="button" className="button secondary" onClick={() => setReloadKey((value) => value + 1)}>
              <RefreshCw size={14} /> 重试
            </button>
          </div>
        ) : null}

        {!loading && selectedDevice?.online && error ? (
          <div className="model-center-state is-error">
            <TriangleAlert size={26} />
            <strong>无法读取模型目录</strong>
            <p>{error}</p>
            <button type="button" className="button secondary" onClick={() => setReloadKey((value) => value + 1)}>
              <RefreshCw size={14} /> 重试
            </button>
          </div>
        ) : null}

        {!loading && selectedDevice?.online && !error && catalog && catalog.models.length === 0 ? (
          <div className="model-center-state">
            <Boxes size={26} />
            <strong>工作机没有返回可用模型</strong>
            <p>确认当前 Codex 版本支持 model/list，或检查工作机的模型配置。</p>
          </div>
        ) : null}

        {!loading && catalog && catalog.models.length > 0 && visibleModels.length === 0 ? (
          <div className="model-center-state compact">
            <Search size={22} />
            <strong>没有匹配模型</strong>
            <p>换一个关键词试试。</p>
          </div>
        ) : null}

        {!loading && visibleModels.length > 0 ? (
          <div className="model-grid">
            {visibleModels.map((model) => {
              const isFavorite = favorites.includes(model.id);
              const isPreferred = preferred?.modelId === model.id;
              const effort = effortDrafts[model.id] || defaultEffortFor(model);
              const context = formatContextWindow(model.contextWindow);
              const maxContext = formatContextWindow(model.maxContextWindow);
              return (
                <article
                  key={model.id}
                  className={classNames("model-card", isPreferred && "is-preferred")}
                >
                  <header className="model-card-head">
                    <div className="model-card-identity">
                      <span className="model-card-icon"><Cpu size={18} /></span>
                      <div>
                        <h2>{model.displayName}</h2>
                        <code>{model.id}</code>
                      </div>
                    </div>
                    <button
                      type="button"
                      className={classNames("model-favorite", isFavorite && "active")}
                      onClick={() => toggleFavorite(model.id)}
                      aria-pressed={isFavorite}
                      title={isFavorite ? "取消收藏" : "收藏模型"}
                      aria-label={isFavorite ? `取消收藏 ${model.displayName}` : `收藏 ${model.displayName}`}
                    >
                      <Star size={16} fill={isFavorite ? "currentColor" : "none"} />
                    </button>
                  </header>

                  <p className="model-description">
                    {model.description || "工作机没有提供这个模型的说明。"}
                  </p>

                  <div className="model-tags">
                    {model.isDefault ? <span className="model-tag is-default">工作机默认</span> : null}
                    {isPreferred ? <span className="model-tag is-preferred">新会话首选</span> : null}
                    {model.inputModalities.includes("image") ? (
                      <span className="model-tag"><ImageIcon size={12} /> 图片输入</span>
                    ) : null}
                    {context ? (
                      <span className="model-tag">
                        {context}{maxContext && maxContext !== context ? ` / ${maxContext}` : ""} 上下文
                      </span>
                    ) : maxContext ? (
                      <span className="model-tag">最大 {maxContext} 上下文</span>
                    ) : null}
                    {model.reasoningEfforts.length > 0 ? (
                      <span className="model-tag"><Brain size={12} /> {model.reasoningEfforts.length} 档推理</span>
                    ) : null}
                  </div>

                  <div className="model-effort-block">
                    <div className="model-effort-head">
                      <span>推理强度</span>
                      <small>{model.defaultReasoningEffort ? `默认 ${effortLabel(model.defaultReasoningEffort)}` : "由模型决定"}</small>
                    </div>
                    {model.reasoningEfforts.length > 0 ? (
                      <div className="model-effort-chips" role="group" aria-label={`${model.displayName}推理强度`}>
                        {model.reasoningEfforts.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            className={classNames(effort === option.id && "selected")}
                            onClick={() =>
                              setEffortDrafts((previous) => ({
                                ...previous,
                                [model.id]: option.id,
                              }))
                            }
                            title={option.description || effortLabel(option.id)}
                            aria-pressed={effort === option.id}
                          >
                            {effortLabel(option.id)}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <span className="model-effort-none">这个模型没有可选推理档位</span>
                    )}
                  </div>

                  <footer className="model-card-foot">
                    <span>{isPreferred ? "新会话会优先使用这个模型" : "选择推理档位后再设为首选"}</span>
                    {isPreferred ? (
                      <button type="button" className="model-preference-button is-current" onClick={removePreferred}>
                        <Check size={14} /> 已设为首选
                      </button>
                    ) : (
                      <button type="button" className="model-preference-button" onClick={() => choosePreferred(model)}>
                        设为首选
                      </button>
                    )}
                  </footer>
                </article>
              );
            })}
          </div>
        ) : null}
      </div>
      {showModelConfig && modelConfig ? (
        <ModelConfigDialog
          deviceId={deviceId}
          config={modelConfig}
          runtimeModels={catalog?.models || []}
          sendRequest={sendRequest}
          onClose={() => setShowModelConfig(false)}
          onSaved={(saved) => {
            setModelConfig(saved);
            setShowModelConfig(false);
            setReloadKey((value) => value + 1);
          }}
        />
      ) : null}
    </section>
  );
}
