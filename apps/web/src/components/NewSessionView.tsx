import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  Folder,
  Laptop,
  LoaderCircle,
  Paperclip,
  Star,
  X,
} from "lucide-react";
import type {
  DeviceSummary,
  MessageAttachment,
  PermissionMode,
  RuntimeCatalog,
  SessionSummary,
} from "@codex-remote/protocol";
import { readPreferredModel } from "../modelPreferences";
import { readPreferredDeviceId, writePreferredDeviceId } from "../devicePreferences";
import type { useRelay } from "../useRelay";
import { classNames, createId, shortPath } from "../utils";
import {
  MAX_IMAGES_PER_MESSAGE,
  clipboardImageFiles,
  fileToBase64,
  imageFileName,
  prepareImageForUpload,
  type ComposerImage,
} from "../imageInput";
import {
  defaultEffortFor,
  modelSupportsImages,
  RuntimeSettingsBar,
  useRuntimeCatalog,
} from "./RuntimeSettings";

type NewSessionViewProps = {
  relay: ReturnType<typeof useRelay>;
  sessions: SessionSummary[];
  devices: DeviceSummary[];
  preferenceScope: string;
  onCancel: () => void;
  onCreated: (session: SessionSummary, notice?: string) => void;
};

type PendingImage = ComposerImage & { file: File };

type CreateSessionResult = {
  session: SessionSummary;
  turn?: Record<string, unknown>;
};

function settingsStorageKey(deviceId: string, threadId: string): string {
  return `codex-remote:runtime-settings:${deviceId}:${threadId}`;
}

function rememberSessionSettings(
  deviceId: string,
  threadId: string,
  model: string,
  reasoningEffort: string,
  permissionMode: PermissionMode,
): void {
  try {
    window.localStorage.setItem(
      settingsStorageKey(deviceId, threadId),
      JSON.stringify({ model, reasoningEffort, permissionMode }),
    );
  } catch {
    // Runtime setting persistence is best-effort.
  }
}

export function NewSessionView({
  relay,
  sessions,
  devices,
  preferenceScope,
  onCancel,
  onCreated,
}: NewSessionViewProps) {
  const [preferredDeviceId, setPreferredDeviceId] = useState(() =>
    readPreferredDeviceId(preferenceScope),
  );
  const fallbackDeviceId =
    devices.find((device) => device.id === preferredDeviceId && device.online)?.id ||
    devices.find((device) => device.online)?.id ||
    devices[0]?.id ||
    "";
  const [deviceId, setDeviceId] = useState(fallbackDeviceId);
  const [cwd, setCwd] = useState("");
  const [customCwd, setCustomCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [modelId, setModelId] = useState("");
  const [providerSelection, setProviderSelection] = useState<{
    deviceId: string;
    id: string;
    choices: NonNullable<RuntimeCatalog["providers"]>;
  } | null>(null);
  const [effortId, setEffortId] = useState("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto-review");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [previewImage, setPreviewImage] = useState<{ src: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const previousDeviceRef = useRef(deviceId);
  const objectUrlsRef = useRef(new Set<string>());

  const deviceCwds = useMemo(() => {
    const seen = new Set<string>();
    const values: string[] = [];
    for (const session of [...sessions].sort((left, right) => right.updatedAt - left.updatedAt)) {
      if (session.deviceId !== deviceId || !session.cwd || seen.has(session.cwd)) continue;
      seen.add(session.cwd);
      values.push(session.cwd);
      if (values.length >= 12) break;
    }
    return values;
  }, [deviceId, sessions]);

  const modelProvider = providerSelection?.deviceId === deviceId ? providerSelection.id : undefined;
  const {
    catalog,
    loading: catalogLoading,
    error: catalogError,
    reload: reloadCatalog,
  } = useRuntimeCatalog(relay, deviceId, modelProvider);
  const providerChoices = catalog?.providers || (
    providerSelection?.deviceId === deviceId ? providerSelection.choices : []
  );
  const selectedProviderId = modelProvider || catalog?.defaultProviderId || "";
  const selectedModel = catalog?.models.find((model) => model.id === modelId) || null;
  const canSendImages = modelSupportsImages(selectedModel);
  const onlineDevices = devices.filter((device) => device.online);
  const selectedDevice = devices.find((device) => device.id === deviceId) || null;

  useEffect(() => {
    if (deviceId || !fallbackDeviceId) return;
    setDeviceId(fallbackDeviceId);
  }, [deviceId, fallbackDeviceId]);

  useEffect(() => {
    const deviceChanged = previousDeviceRef.current !== deviceId;
    previousDeviceRef.current = deviceId;
    if (deviceChanged) {
      setCwd(deviceCwds[0] || "");
      setCustomCwd("");
      setModelId("");
      setEffortId("");
      return;
    }
    if (!cwd && deviceCwds[0]) setCwd(deviceCwds[0]);
  }, [cwd, deviceCwds, deviceId]);

  useEffect(() => {
    if (!catalog || catalogLoading) return;
    const preferred = readPreferredModel(deviceId);
    const preferredModel = preferred
      ? catalog.models.find((model) => model.id === preferred.modelId)
      : null;
    const selected =
      catalog.models.find((model) => model.id === modelId) ||
      preferredModel ||
      catalog.models.find((model) => model.id === catalog.defaultModel) ||
      catalog.models[0];
    if (!selected) {
      if (modelId) setModelId("");
      if (effortId) setEffortId("");
      return;
    }
    if (selected.id !== modelId) setModelId(selected.id);
    if (!selected.reasoningEfforts.some((effort) => effort.id === effortId)) {
      const preferredEffort =
        preferredModel?.id === selected.id &&
        selected.reasoningEfforts.some(
          (effort) => effort.id === preferred?.reasoningEffort,
        )
          ? preferred?.reasoningEffort
          : null;
      setEffortId(preferredEffort || defaultEffortFor(selected));
    }
  }, [catalog, catalogLoading, deviceId, effortId, modelId]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 88), 220)}px`;
  }, [prompt]);

  useEffect(() => {
    return () => {
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
      objectUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!previewImage) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [previewImage]);

  const openImagePreview = useCallback((src: string, name: string) => {
    setPreviewImage({ src, name });
  }, []);

  function chooseDevice(nextDeviceId: string): void {
    setDeviceId(nextDeviceId);
    setPreferredDeviceId(nextDeviceId);
    writePreferredDeviceId(preferenceScope, nextDeviceId);
    setError("");
  }

  function useRecentCwd(value: string): void {
    setCwd(value);
    setError("");
  }

  function applyCustomCwd(): void {
    const value = customCwd.trim();
    if (!value) return;
    setCwd(value);
    setCustomCwd("");
    setError("");
  }

  function openImagePicker(): void {
    if (!canSendImages) {
      setError(
        catalogLoading
          ? "正在读取模型能力，请稍后再添加图片。"
          : "当前模型不支持图片输入；请切换到带“图片”标记的模型。",
      );
      return;
    }
    imageInputRef.current?.click();
  }

  async function addImages(fileList: FileList | File[] | null): Promise<void> {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    if (!canSendImages) {
      setError(
        catalogLoading
          ? "正在读取模型能力，请稍后再添加图片。"
          : "当前模型不支持图片输入；请切换到带“图片”标记的模型。",
      );
      return;
    }
    const room = MAX_IMAGES_PER_MESSAGE - images.length;
    if (room <= 0) {
      setError(`每条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片。`);
      return;
    }

    setError("");
    for (const originalFile of files.slice(0, room)) {
      let file: File;
      let mediaType: string;
      try {
        const prepared = await prepareImageForUpload(originalFile);
        file = prepared.file;
        mediaType = prepared.mediaType;
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
        continue;
      }
      const name = imageFileName(file, mediaType);
      const previewUrl = URL.createObjectURL(file);
      objectUrlsRef.current.add(previewUrl);
      setImages((previous) => [
        ...previous,
        {
          localId: createId(),
          previewUrl,
          file,
          path: "",
          name,
          mediaType,
          size: file.size,
          status: "ready",
        },
      ]);
    }
    if (files.length > room) {
      setError(`每条消息最多添加 ${MAX_IMAGES_PER_MESSAGE} 张图片。`);
    }
  }

  function pasteImages(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    const files = clipboardImageFiles(event.clipboardData);
    if (files.length === 0) return;
    if (!event.clipboardData.getData("text/plain")) event.preventDefault();
    void addImages(files);
  }

  function removeImage(localId: string): void {
    const target = images.find((image) => image.localId === localId);
    if (target) {
      URL.revokeObjectURL(target.previewUrl);
      objectUrlsRef.current.delete(target.previewUrl);
    }
    setImages((previous) => previous.filter((image) => image.localId !== localId));
  }

  async function uploadImage(image: PendingImage): Promise<MessageAttachment> {
    const dataBase64 = await fileToBase64(image.file);
    return relay.sendRequest<MessageAttachment>(
      "attachment.upload",
      { name: image.name, mediaType: image.mediaType, dataBase64 },
      deviceId,
    );
  }

  async function submit(event?: React.FormEvent): Promise<void> {
    event?.preventDefault();
    const text = prompt.trim();
    if (!deviceId || !cwd.trim() || busy || (!text && images.length === 0)) return;
    if (modelProvider && (catalogLoading || !selectedModel)) return;
    if (images.length > 0 && !canSendImages) {
      setError("当前模型不支持图片输入；请切换到带“图片”标记的模型。");
      return;
    }

    setBusy(true);
    setError("");
    const runtime = {
      cwd: cwd.trim(),
      modelProvider: selectedProviderId || undefined,
      model: selectedModel?.id || undefined,
      reasoningEffort:
        selectedModel && effortId ? effortId : undefined,
      permissionMode,
    };

    try {
      if (images.length === 0) {
        const result = await relay.sendRequest<CreateSessionResult>(
          "session.create",
          { ...runtime, prompt: text || undefined },
          deviceId,
        );
        rememberSessionSettings(
          result.session.deviceId,
          result.session.threadId,
          runtime.model || "",
          runtime.reasoningEffort || "",
          permissionMode,
        );
        onCreated(result.session);
        return;
      }

      const created = await relay.sendRequest<CreateSessionResult>(
        "session.create",
        runtime,
        deviceId,
      );
      rememberSessionSettings(
        created.session.deviceId,
        created.session.threadId,
        runtime.model || "",
        runtime.reasoningEffort || "",
        permissionMode,
      );

      try {
        const attachments: MessageAttachment[] = [];
        for (const image of images) {
          attachments.push(await uploadImage(image));
        }
        await relay.sendRequest(
          "message.send",
          {
            threadId: created.session.threadId,
            text,
            clientMessageId: createId(),
            attachments,
            model: runtime.model,
            reasoningEffort: runtime.reasoningEffort,
            permissionMode,
          },
          deviceId,
        );
        onCreated(created.session);
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : String(failure);
        onCreated(
          created.session,
          `会话已创建，但消息或图片发送失败：${message}`,
        );
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  }

  const canSubmit =
    Boolean(deviceId && cwd.trim()) &&
    !busy &&
    (!modelProvider || (!catalogLoading && Boolean(selectedModel))) &&
    (Boolean(prompt.trim()) || images.length > 0);

  return (
    <section className="new-session-view">
      <div className="new-session-topbar">
        <button
          type="button"
          className="new-session-back"
          onClick={onCancel}
          title="返回会话列表"
          aria-label="返回会话列表"
        >
          <ArrowLeft size={17} />
          <span>返回</span>
        </button>
        <div className="new-session-topbar-title">新建任务</div>
        <span
          className={classNames(
            "new-session-topbar-status",
            selectedDevice?.online && "is-online",
          )}
        >
          <span className={classNames("status-dot", selectedDevice?.online && "online")} />
          {selectedDevice?.online ? "设备在线" : "等待设备"}
        </span>
      </div>

      <form className="new-session-inner" onSubmit={(event) => void submit(event)}>
        <div className="new-session-heading">
          <h1>接下来要做什么？</h1>
          <p>描述任务并选择运行位置，Codex 会从该工作目录开始执行。</p>
        </div>

        <div className="new-session-card">
          <textarea
            ref={textareaRef}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onPaste={pasteImages}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder="描述你想完成的任务，可以粘贴日志、需求或图片…"
            rows={1}
            aria-label="任务内容"
            autoFocus
          />

          <input
            ref={imageInputRef}
            className="visually-hidden"
            type="file"
            accept="image/*,.heic,.heif"
            multiple
            onChange={(event) => {
              void addImages(event.target.files);
              event.target.value = "";
            }}
            tabIndex={-1}
            aria-hidden="true"
          />

          {images.length > 0 ? (
            <div className="composer-attachments new-session-attachments" aria-label="待发送图片">
              {images.map((image) => (
                <div className="composer-attachment" key={image.localId}>
                  <button
                    type="button"
                    className="composer-attachment-preview"
                    onClick={() => openImagePreview(image.previewUrl, image.name)}
                    title={`查看原图 ${image.name}`}
                    aria-label={`查看原图 ${image.name}`}
                  >
                    <img src={image.previewUrl} alt={image.name} />
                  </button>
                  <button
                    type="button"
                    className="composer-attachment-remove"
                    onClick={() => removeImage(image.localId)}
                    title="移除图片"
                    aria-label={`移除 ${image.name}`}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          <div className="new-session-toolbar">
            <button
              type="button"
              className={classNames(
                "composer-image",
                catalog && !canSendImages && "is-unsupported",
              )}
              onClick={openImagePicker}
              title={
                canSendImages
                  ? "添加图片"
                  : "当前模型不支持图片，切换到带“图片”标记的模型"
              }
              aria-label="添加图片"
            >
              <Paperclip size={17} />
            </button>
            <RuntimeSettingsBar
              catalog={catalog}
              catalogLoading={catalogLoading}
              catalogError={catalogError}
              modelId={modelId}
              effortId={effortId}
              permissionMode={permissionMode}
              running={false}
              onModelChange={(nextModelId, nextEffortId) => {
                setModelId(nextModelId);
                setEffortId(nextEffortId);
              }}
              onEffortChange={setEffortId}
              onPermissionChange={setPermissionMode}
              onReloadCatalog={reloadCatalog}
            />
            <span className="new-session-submit-hint">
              Enter 开始 · Shift + Enter 换行
            </span>
            <button
              type="submit"
              className="new-session-send"
              disabled={!canSubmit}
              title="开始会话"
              aria-label="开始会话"
            >
              {busy ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <>
                  <span>开始</span>
                  <ArrowUp size={14} />
                </>
              )}
            </button>
          </div>
        </div>

        <div className="new-session-context">
          {providerChoices.length > 0 ? (
            <label className="new-session-provider">
              <span>模型供应商</span>
              <select
                value={selectedProviderId}
                disabled={busy}
                onChange={(event) => {
                  setProviderSelection({ deviceId, id: event.target.value, choices: providerChoices });
                  setModelId("");
                  setEffortId("");
                  setError("");
                }}
              >
                {providerChoices.map((provider) => (
                  <option value={provider.id} key={provider.id} disabled={!provider.available}>
                    {provider.name}{provider.available ? "" : "（待配置）"}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <span className="new-session-context-label">运行位置</span>
          <details className="new-context-picker">
            <summary>
              <Laptop size={14} />
              <span>{selectedDevice?.name || "选择设备"}</span>
              <ChevronDown size={13} />
            </summary>
            <div className="new-context-menu">
              <div className="new-context-heading">设备（选择后记住为默认）</div>
              {devices.length === 0 ? (
                <div className="new-context-empty">还没有已配对设备。</div>
              ) : (
                devices.map((device) => (
                  <button
                    type="button"
                    className={classNames(
                      "new-context-option",
                      device.id === deviceId && "selected",
                    )}
                    key={device.id}
                    disabled={!device.online}
                    onClick={(event) => {
                      chooseDevice(device.id);
                      event.currentTarget.closest("details")?.removeAttribute("open");
                    }}
                  >
                    <span className="new-context-option-main">
                      <span
                        className={classNames("status-dot", device.online && "online")}
                      />
                      <span>{device.name}</span>
                      {device.id === preferredDeviceId ? (
                        <span className="new-context-default-badge"><Star size={10} /> 默认</span>
                      ) : null}
                    </span>
                    <span className="new-context-option-meta">
                      {device.online ? "在线" : "离线"}
                    </span>
                    {device.id === deviceId ? <Check size={14} /> : null}
                  </button>
                ))
              )}
            </div>
          </details>

          <details className="new-context-picker new-cwd-picker">
            <summary>
              <Folder size={14} />
              <span>{cwd ? shortPath(cwd) : "选择工作目录"}</span>
              <ChevronDown size={13} />
              {cwd ? <span className="new-context-full-path">{cwd}</span> : null}
            </summary>
            <div className="new-context-menu new-cwd-menu">
              {deviceCwds.length > 0 ? (
                <div className="new-context-section">
                  <div className="new-context-heading">最近目录</div>
                  {deviceCwds.map((value) => (
                    <button
                      type="button"
                      className={classNames(
                        "new-context-option",
                        value === cwd && "selected",
                      )}
                      key={value}
                      onClick={(event) => {
                        useRecentCwd(value);
                        event.currentTarget.closest("details")?.removeAttribute("open");
                      }}
                    >
                      <span className="new-context-option-main">
                        <Folder size={13} />
                        <span>{shortPath(value)}</span>
                      </span>
                      <span className="new-context-option-meta" title={value}>
                        {value}
                      </span>
                      {value === cwd ? <Check size={14} /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="new-context-section new-cwd-custom">
                <div className="new-context-heading">其他目录</div>
                <div className="new-cwd-input-row">
                  <input
                    value={customCwd}
                    onChange={(event) => setCustomCwd(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      applyCustomCwd();
                    }}
                    placeholder={cwd || "/path/to/project"}
                    aria-label="输入工作目录绝对路径"
                  />
                  <button
                    type="button"
                    onClick={applyCustomCwd}
                    disabled={!customCwd.trim()}
                  >
                    使用
                  </button>
                </div>
              </div>
            </div>
          </details>

          {onlineDevices.length === 0 ? (
            <span className="new-session-offline">没有在线设备</span>
          ) : null}
        </div>

        {error ? <div className="error-banner new-session-error">{error}</div> : null}
      </form>
      {previewImage ? (
        <div
          className="image-preview"
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览：${previewImage.name}`}
          onClick={(event) => {
            if (event.target === event.currentTarget) setPreviewImage(null);
          }}
        >
          <button
            type="button"
            className="image-preview-close"
            onClick={() => setPreviewImage(null)}
            title="关闭预览"
            aria-label="关闭图片预览"
            autoFocus
          >
            <X size={20} />
          </button>
          <img src={previewImage.src} alt={previewImage.name} />
        </div>
      ) : null}
    </section>
  );
}
