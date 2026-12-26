/** Image generation model settings page (Asset Maid `axt` panel "image-model" 144098; provider boxes 144108-144577). */
import { useRef, useState } from "preact/hooks";
import {
  CHARACTER_REFERENCE_TYPES,
  IMAGE_SIZE_PRESETS,
  NOVELAI_MODELS,
  NOVELAI_V5_FULL_MODEL,
  NOVELAI_V5_MEDIUM_MODEL,
  novelAISamplingOptions,
  generationProviderFromLumiverse,
  isNovelAIV5Model,
  novelAIEffortAvailable,
  type NovelAIEffort,
  promptCodecForProvider,
  type V5ReferenceType,
  V5_REFERENCE_TYPES,
  supportsV5References,
  type CustomImageSize,
  type GenerationProvider,
  type InlayConfig
} from "../../../shared/contract/config.js";
import type { ImageConnectionSummary } from "../../../shared/contract/rpc.js";
import { useApp, useRpcQuery } from "../../state/app-state.js";
import { toRpcError } from "../../rpc/client.js";
import { IconButton, Select, TextField, cn, type SelectOption } from "../ui/index.js";
import { useConfigForm, type ConfigForm } from "./config-form.js";
import { AlertCircleIcon, PlugIcon, SpinnerIcon } from "./icons.js";
import { COMMON_LABELS as C, IMAGE_LABELS as I, PAGE_TITLES } from "./labels.js";
import { Badge, Card, ChoiceCard, Column, Columns, CommitSlider, ErrorBanner, Field, LabeledCheckbox, LoadingBox, NumberField, SaveActions, SettingsFrame, useFieldId } from "./parts.js";

const PROVIDER_KINDS: Array<{ value: GenerationProvider; gradient: string }> = [
  { value: "novelai", gradient: "from-primary/28 via-primary/10 to-transparent" },
  { value: "comfy-ui", gradient: "from-success/28 via-success/10 to-transparent" }
];

/** The connection a config points at ("" = the default connection). */
export function resolveImageConnection(connections: readonly ImageConnectionSummary[], connectionId: string): ImageConnectionSummary | undefined {
  return connectionId ? connections.find((c) => c.id === connectionId) : connections.find((c) => c.isDefault) ?? connections[0];
}

/** Patch for choosing a connection (provider follows the connection; the model override is cleared). */
export function connectionPatch(connections: readonly ImageConnectionSummary[], connectionId: string) {
  const connection = resolveImageConnection(connections, connectionId);
  return { image: { connectionId, provider: connection?.provider ?? "", model: "" } };
}

/** Size preset options: built-in sizes + custom sizes (`Z0`). */
export function sizeOptions(customSizes: readonly CustomImageSize[], width: number, height: number): SelectOption[] {
  const options: SelectOption[] = [
    ...IMAGE_SIZE_PRESETS.map((p) => ({ value: `${p.width}x${p.height}`, label: `${p.width} × ${p.height}` })),
    ...customSizes.map((s) => ({ value: `${s.width}x${s.height}`, label: `${s.width} × ${s.height} · ${I.customSize}` }))
  ];
  const current = `${width}x${height}`;
  if (!options.some((o) => o.value === current)) options.push({ value: current, label: C.existingValue(`${width} × ${height}`) });
  return options;
}

export function ImageModelSettingsPage() {
  const app = useApp();
  const form = useConfigForm();
  const config = form.config;
  const connections = useRpcQuery("connections.listImage", {});
  const list = connections.data?.connections ?? [];
  const resolved = config ? resolveImageConnection(list, config.image.connectionId) : undefined;
  const models = useRpcQuery("connections.listImageModels", resolved ? { connectionId: resolved.id } : null);
  const [test, setTest] = useState<{ status: "idle" | "loading" | "success" | "error"; text?: string; title?: string }>({ status: "idle" });
  /** Counts tests and connection changes: a result that arrives after either is dropped. */
  const testRun = useRef(0);
  const connectionFieldId = useFieldId("ii-image-connection");

  const actions = <SaveActions dirty={form.dirty} saving={form.saving} error={form.error} onSave={() => void form.save()} />;
  if (!config) return <SettingsFrame section="image-model" title={PAGE_TITLES["image-model"]} actions={actions}><LoadingBox /></SettingsFrame>;

  // null: the connection's provider is not NovelAI or ComfyUI (not supported since the generic providers were removed).
  const kind = generationProviderFromLumiverse(resolved?.provider ?? config.image.provider);
  const codec = kind ? promptCodecForProvider(kind) : null;
  const connectionOptions: SelectOption[] = [
    { value: "", label: resolved && !config.image.connectionId ? `${C.connectionDefault} (${resolved.name})` : C.connectionDefault },
    // Only NovelAI and ComfyUI connections are offered; a selected unsupported one stays listed below as an existing value.
    ...list.filter((c) => c.generationProvider).map((c) => ({ value: c.id, label: `${c.name} · ${c.provider}${c.model ? ` · ${c.model}` : ""}` }))
  ];
  if (config.image.connectionId && !list.some((c) => c.id === config.image.connectionId && c.generationProvider)) connectionOptions.push({ value: config.image.connectionId, label: C.existingValue(config.image.connectionId) });
  const listed = models.data?.models ?? [];
  const modelList = listed.length || kind !== "novelai" ? listed : NOVELAI_MODELS.map((m) => ({ id: m.value, label: m.label }));
  const modelOptions: SelectOption[] = [{ value: "", label: C.connectionModel(resolved?.model ?? "") }, ...modelList.map((m) => ({ value: m.id, label: m.label || m.id }))];
  if (config.image.model && !modelList.some((m) => m.id === config.image.model)) modelOptions.splice(1, 0, { value: config.image.model, label: C.existingValue(config.image.model) });

  const runTest = async () => {
    const run = ++testRun.current;
    setTest({ status: "loading" });
    try {
      const result = await app.call("image.testConnection", { connectionId: resolved?.id });
      if (run !== testRun.current) return;
      setTest(result.ok ? { status: "success", text: I.connected(result.latencyMs) } : { status: "error", text: I.connectionFailed, title: result.error?.message });
    } catch (caught) {
      if (run !== testRun.current) return;
      setTest({ status: "error", text: I.connectionFailed, title: toRpcError(caught).message });
    }
  };
  const chooseConnection = (connectionId: string) => {
    testRun.current += 1;
    setTest({ status: "idle" });
    void form.apply(connectionPatch(list, connectionId));
  };

  return (
    <SettingsFrame section="image-model" title={PAGE_TITLES["image-model"]} actions={actions} banner={<ErrorBanner message={form.error} />} className="gap-8">
      <div class="grid min-w-0 grid-cols-2 gap-3 mobile:grid-cols-1" role="radiogroup" aria-label={I.connectionGroup} data-image-generation-provider-selector="">
        {PROVIDER_KINDS.map((option) => {
          const first = list.find((c) => generationProviderFromLumiverse(c.provider) === option.value);
          return (
            <ChoiceCard key={option.value} selected={kind === option.value} label={I.providerKinds[option.value].label} description={I.providerKinds[option.value].description}
              gradient={option.gradient} disabled={!first && kind !== option.value}
              onSelect={() => { if (kind !== option.value && first) chooseConnection(first.id); }}
              data-image-generation-provider-option={option.value} />
          );
        })}
      </div>
      <Card data-image-provider-settings-box="connection">
        <Columns>
          <Field label={I.connection} htmlFor={connectionFieldId} hint={list.length || connections.loading ? I.connectionHint : I.noConnections}>
            <div class="flex min-w-0 items-center gap-1.5">
              <div class="min-w-0 flex-1">
                <Select id={connectionFieldId} aria-label={I.connection} value={config.image.connectionId} options={connectionOptions}
                  onValueChange={chooseConnection} />
              </div>
              <IconButton label={I.testConnection} disabled={!resolved || test.status === "loading"} onClick={() => void runTest()}
                className={cn(test.status === "success" && "text-success", test.status === "error" && "text-destructive")} title={test.title ?? I.testConnection}>
                {test.status === "loading" ? <SpinnerIcon /> : test.status === "error" ? <AlertCircleIcon /> : <PlugIcon />}
              </IconButton>
            </div>
            {test.text ? <span class={cn("text-3xs font-medium", test.status === "success" ? "text-success" : "text-destructive")} title={test.title} role="status">{test.text}</span> : null}
          </Field>
          <Column>
            <Field label={I.model}>
              <Select aria-label={I.modelAria} value={config.image.model} options={modelOptions}
                onValueChange={(value) => void form.apply({ image: { model: value }, ...(kind === "novelai" && isNovelAIV5Model(value) ? { novelai: { characterReferenceEnabled: false } } : {}) })} />
            </Field>
            {kind === "novelai" ? <EffortField form={form} config={config} model={config.image.model || resolved?.model || ""} /> : null}
            <div class="flex flex-wrap items-center gap-2 text-xs font-bold text-muted-foreground">
              {I.promptFormat}
              {codec ? <Badge tone="primary">{I.codecs[codec]}</Badge> : null}
            </div>
          </Column>
        </Columns>
      </Card>
      {kind === "novelai" ? <NovelAIBox form={form} config={config} model={config.image.model || resolved?.model || ""} /> : null}
      {kind === "comfy-ui" ? <ComfyBox form={form} config={config} connection={resolved} /> : null}
      {resolved && !kind ? (
        <Card title={I.unsupportedBox} data-image-provider-settings-box="unsupported">
          <p class="text-xs leading-relaxed text-muted-foreground">{I.unsupportedNote}</p>
        </Card>
      ) : null}
    </SettingsFrame>
  );
}

/**
 * NovelAI V5 Full High / Medium (AM 0.9.90 `$nt$990` N 106200): shown only for V5 Full. Switching never touches the stored
 * steps, sampler, CFG rescale or negatives, so High uses them again; a stored `-medium` model becomes V5 Full + effort.
 */
function EffortField({ form, config, model }: { form: ConfigForm; config: InlayConfig; model: string }) {
  if (!novelAIEffortAvailable(model)) return null;
  const effort: NovelAIEffort = model === NOVELAI_V5_MEDIUM_MODEL ? "medium" : config.novelai.effort;
  const options: SelectOption<NovelAIEffort>[] = [{ value: "high", label: I.effortHigh }, { value: "medium", label: I.effortMedium }];
  return (
    <Field label={I.effort}>
      <Select aria-label={I.effortAria} value={effort} options={options}
        onValueChange={(value) => void form.apply({ novelai: { effort: value }, ...(config.image.model === NOVELAI_V5_MEDIUM_MODEL ? { image: { model: NOVELAI_V5_FULL_MODEL } } : {}) })} />
      {effort === "medium" ? <p role="status" class="text-2xs leading-relaxed text-muted-foreground" data-novelai-effort-note="">{I.effortMediumNote}</p> : null}
    </Field>
  );
}

function NovelAIBox({ form, config, model }: { form: ConfigForm; config: InlayConfig; model: string }) {
  const nai = config.novelai;
  const v5 = isNovelAIV5Model(model);
  const referenceDisabled = v5 && !supportsV5References(model);
  const referenceStrength = v5 ? nai.v5ReferenceStrength ?? nai.characterReferenceStrength : nai.characterReferenceStrength;
  const referenceType = v5 ? nai.v5ReferenceType ?? nai.characterReferenceType : nai.characterReferenceType;
  const ids = { steps: useFieldId("ii-nai-steps"), scale: useFieldId("ii-nai-scale"), rescale: useFieldId("ii-nai-rescale") };
  const sampling = novelAISamplingOptions(model);
  const samplerOptions: SelectOption[] = sampling.samplers.map((s) => ({ value: s.value, label: s.label }));
  if (!samplerOptions.some((o) => o.value === nai.sampler)) samplerOptions.push({ value: nai.sampler, label: C.existingValue(nai.sampler), disabled: true });
  const scheduleOptions: SelectOption[] = sampling.noiseSchedules.map((s) => ({ value: s, label: s }));
  if (!scheduleOptions.some((o) => o.value === nai.noiseSchedule)) scheduleOptions.push({ value: nai.noiseSchedule, label: C.existingValue(nai.noiseSchedule), disabled: true });
  const referenceTypes: SelectOption<V5ReferenceType>[] = (v5 ? V5_REFERENCE_TYPES : CHARACTER_REFERENCE_TYPES).map((t) => ({ value: t, label: t }));
  return (
    <Card title={I.novelaiBox} data-image-provider-settings-box="novelai">
      <Columns>
        <Column className={cn(referenceDisabled && "opacity-45")}>
          <div class="grid gap-3" aria-disabled={referenceDisabled || undefined} inert={referenceDisabled || undefined}>
            <div class="flex flex-wrap items-end gap-3">
              <LabeledCheckbox label={I.referenceEnabled} checked={v5 ? nai.v5ReferenceEnabled === true : nai.characterReferenceEnabled} background="promptField"
                className="h-9" onCheckedChange={(checked) => void form.apply({ novelai: v5 ? { v5ReferenceEnabled: checked } : { characterReferenceEnabled: checked } })} />
              <Field label={I.referenceType} className="min-w-40 flex-1">
                <Select aria-label={I.referenceType} value={referenceType} options={referenceTypes}
                  onValueChange={(value) => void form.apply({ novelai: v5 ? { v5ReferenceType: value } : { characterReferenceType: value === "outfit" ? "character" : value } })} />
              </Field>
            </div>
            <Field label={`${I.referenceStrength} · ${referenceStrength.toFixed(2)}`}>
              <CommitSlider label={I.referenceStrength} value={referenceStrength} min={0} max={v5 ? 5 : 1} step={0.05} format={(v) => v.toFixed(2)}
                onCommit={(value) => void form.apply({ novelai: v5 ? { v5ReferenceStrength: value } : { characterReferenceStrength: value } })} />
            </Field>
            {v5 ? <>
              {(referenceType === "character" || referenceType === "character&style") && <LabeledCheckbox
                label="Prefer same outfit" checked={nai.characterReferencePreferSameOutfit === true}
                onCheckedChange={(checked) => void form.apply({ novelai: { characterReferencePreferSameOutfit: checked } })} />}
              <LabeledCheckbox label="Allow multiple character references" checked={nai.multiCharacterReferenceEnabled === true}
                onCheckedChange={(checked) => void form.apply({ novelai: { multiCharacterReferenceEnabled: checked } })} />
            </> : <Field label={`${I.referenceFidelity} · ${nai.characterReferenceFidelity.toFixed(2)}`}>
              <CommitSlider label={I.referenceFidelity} value={nai.characterReferenceFidelity} min={0} max={1} step={0.05} format={(v) => v.toFixed(2)}
                onCommit={(value) => void form.apply({ novelai: { characterReferenceFidelity: value } })} />
            </Field>}
          </div>
          {v5 ? <p class="text-2xs text-muted-foreground">{referenceDisabled ? "References are unavailable for this model." : I.referenceV5Note}</p> : null}
        </Column>
        <Column>
          <div class="grid grid-cols-2 gap-3">
            <Field label={I.sampler}>
              <Select aria-label={I.samplerAria} value={nai.sampler} options={samplerOptions} onValueChange={(value) => void form.apply({ novelai: { sampler: value } })} />
            </Field>
            <Field label={I.noiseSchedule}>
              <Select aria-label={I.noiseScheduleAria} value={nai.noiseSchedule} options={scheduleOptions} onValueChange={(value) => void form.apply({ novelai: { noiseSchedule: value } })} />
            </Field>
          </div>
          <div class="grid grid-cols-3 gap-3">
            <Field label={I.steps} htmlFor={ids.steps}>
              <NumberField id={ids.steps} value={nai.steps} min={1} max={50} step={1} onValueChange={(value) => form.draft({ novelai: { steps: value } })} />
            </Field>
            <Field label={I.scale} htmlFor={ids.scale}>
              <NumberField id={ids.scale} value={nai.scale} min={0} max={20} step={0.1} onValueChange={(value) => form.draft({ novelai: { scale: value } })} />
            </Field>
            <Field label={I.cfgRescale} htmlFor={ids.rescale}>
              <NumberField id={ids.rescale} value={nai.cfgRescale} min={0} max={1} step={0.1} onValueChange={(value) => form.draft({ novelai: { cfgRescale: value } })} />
            </Field>
          </div>
          <Field label={I.size}>
            <Select aria-label={I.sizeAria} value={`${nai.width}x${nai.height}`} options={sizeOptions(config.runtime.customImageSizes, nai.width, nai.height)}
              onValueChange={(value) => {
                const [width, height] = value.split("x").map(Number);
                if (width && height) void form.apply({ novelai: { width, height } });
              }} />
          </Field>
          <div class="grid gap-2">
            {v5 && <div class="grid gap-1">
              <LabeledCheckbox label="Art direction" checked={nai.artDirection === true} background="promptField" className="h-9 w-full"
                onCheckedChange={(checked) => void form.apply({ novelai: { artDirection: checked } })} />
              <p class="text-2xs text-muted-foreground">Direct framing and lighting for V5 illustrations and individual comic panels. Simultaneous uses the chat model. Saved presets stay unchanged.</p>
              {nai.artDirection && <>
                <LabeledCheckbox label="Verify character tags" checked={nai.artDirectionIdentity === true}
                  onCheckedChange={(checked) => void form.apply({ novelai: { artDirectionIdentity: checked } })} />
                <p class="text-2xs text-muted-foreground">Check names and forms with the planner. Sends short name queries and the model ID to NovelAI autocomplete. New cast members can add planner calls. Existing profiles stay unchanged.</p>
                {nai.artDirectionIdentity === true && <>
                  <LabeledCheckbox label="Start verification early" checked={nai.artDirectionEarly === true}
                    onCheckedChange={(checked) => void form.apply({ novelai: { artDirectionEarly: checked } })} />
                  <p class="text-2xs text-muted-foreground">In Simultaneous, the planner can read the first paragraph and proposed identities while the reply is still streaming. Changed or interrupted replies may cost an extra call. NovelAI waits for the completed scene block.</p>
                </>}
                <LabeledCheckbox label="Refine group scenes" checked={nai.artDirectionRefine === true}
                  onCheckedChange={(checked) => void form.apply({ novelai: { artDirectionRefine: checked } })} />
                <p class="text-2xs text-muted-foreground">Let the planner refine poses and framing for 2–6 characters in a single illustration. Comic pages keep their panel layout. Adds one call for up to four eligible images ready together. Streaming can use one call per image. Respects your coordinate setting.</p>
                <LabeledCheckbox label="Include nearby chat context" checked={nai.artDirectionContext === true}
                  onCheckedChange={(checked) => void form.apply({ novelai: { artDirectionContext: checked } })} />
                <p class="text-2xs text-muted-foreground">Share up to 8,000 characters from the preceding user message and previous reply with the image planner. Simultaneous uses the history already in chat.</p>
              </>}
            </div>}
            <LabeledCheckbox label={I.qualityToggle} checked={nai.qualityToggle} background="promptField" className="h-9 w-full" onCheckedChange={(checked) => void form.apply({ novelai: { qualityToggle: checked } })} />
            <LabeledCheckbox label={I.useOrder} checked={nai.useOrder} background="promptField" className="h-9 w-full" onCheckedChange={(checked) => void form.apply({ novelai: { useOrder: checked } })} />
            <LabeledCheckbox label={I.useCoords} checked={nai.useCoords} background="promptField" className="h-9 w-full" onCheckedChange={(checked) => void form.apply({ novelai: { useCoords: checked } })} />
          </div>
        </Column>
      </Columns>
    </Card>
  );
}

function ComfyBox({ form, config, connection }: { form: ConfigForm; config: InlayConfig; connection?: ImageConnectionSummary }) {
  const ids = { workflow: useFieldId("ii-comfy-workflow"), timeout: useFieldId("ii-comfy-timeout") };
  const workflows = connection?.workflows ?? [];
  const id = config.image.comfyuiWorkflowId;
  const selected = workflows.find(w => id ? w.id === id : w.active);
  const active = workflows.find(w => w.active);
  const directing = config.jevConnection.autoDirection && config.jevConnection.cinematicAnima !== false;
  return (
    <Card title={I.comfyBox} data-image-provider-settings-box="comfy-ui">
      <Columns>
        <Column>
          {workflows.length ? (
            <Field label="Saved workflow" htmlFor={ids.workflow} hint="Applies to Inlay only. The connection default stays unchanged.">
              <Select id={ids.workflow} aria-label="Saved workflow" value={id}
                options={[
                  { value: "", label: active ? "Follow connection · " + active.name : "Follow connection" },
                  ...workflows.map(w => ({ value: w.id, label: w.name })),
                  ...(id && !selected ? [{ value: id, label: "Missing workflow · " + id }] : []),
                ]}
                onValueChange={(comfyuiWorkflowId) => void form.apply({ image: { comfyuiWorkflowId } })} />
            </Field>
          ) : (
            <Field label={I.workflowId} htmlFor={ids.workflow} hint={I.workflowIdHint}>
              <TextField id={ids.workflow} className="bg-surface-prompt-field" value={id} aria-label={I.workflowIdAria} autoComplete="off"
                onInput={(event) => form.draft({ image: { comfyuiWorkflowId: (event.currentTarget as HTMLInputElement).value } })} />
            </Field>
          )}
          {selected?.sceneLayout ? (
            <div class="grid gap-1 text-xs" data-ii-layout-workflow="">
              <strong>Scene layout · {directing ? "Ready" : "Paused"}</strong>
              <p class="text-muted-foreground">{directing
                ? "Auto draws silhouettes and contact points for each shot. Open a generated image to compare its layout."
                : "Turn on automatic scene direction and cinematic prompts to draw layouts for Anima."}</p>
              {!directing && <button type="button" class="justify-self-start font-bold text-primary underline"
                onClick={() => void form.apply({ jevConnection: { autoDirection: true, cinematicAnima: true } })}>Enable automatic direction and cinematic prompts</button>}
            </div>
          ) : id && workflows.length && !selected ? <p role="alert" class="text-xs text-destructive">Choose a workflow saved on this connection.</p> : null}
          <Field label={I.timeout} htmlFor={ids.timeout}>
            <div class="flex items-center gap-2">
              <NumberField id={ids.timeout} aria-label={I.timeoutAria} value={Math.round(config.runtime.comfyuiCompletionTimeoutMs / 1000)} min={1} max={3600} step={1}
                onValueChange={(value) => form.draft({ runtime: { comfyuiCompletionTimeoutMs: Math.round(value) * 1000 } })} />
              <span class="text-xs text-muted-foreground">s</span>
            </div>
          </Field>
        </Column>
        <Column>
          <LabeledCheckbox label={I.characterReference} checked={config.runtime.comfyuiCharacterReferenceEnabled} background="promptField" className="h-9 w-full"
            onCheckedChange={(checked) => void form.apply({ runtime: { comfyuiCharacterReferenceEnabled: checked } })} />
          <LabeledCheckbox label={I.outfitReference} checked={config.runtime.comfyuiOutfitReferenceEnabled} background="promptField" className="h-9 w-full"
            onCheckedChange={(checked) => void form.apply({ runtime: { comfyuiOutfitReferenceEnabled: checked } })} />
        </Column>
      </Columns>
    </Card>
  );
}
