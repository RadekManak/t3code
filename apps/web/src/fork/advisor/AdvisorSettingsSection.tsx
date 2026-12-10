import {
  ADVISOR_LIMITS,
  type AdvisorSettingsPatch,
  DEFAULT_ADVISOR_PROMPT,
  resolveAdvisorSettings,
} from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderModelPicker } from "../../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../../components/chat/TraitsPicker";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { useScopedModelDisabledReason } from "../../components/settings/useScopedModelAvailability";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { toastManager } from "../../components/ui/toast";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";

function NumberSetting(props: {
  value: number;
  limits: { readonly minimum: number; readonly maximum: number };
  ariaLabel: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    const parsed = Math.round(Number(draft));
    if (draft.trim() === "" || !Number.isFinite(parsed)) return;
    const next = Math.min(props.limits.maximum, Math.max(props.limits.minimum, parsed));
    if (next !== props.value) props.onCommit(next);
  };
  return (
    <Input
      size="sm"
      type="number"
      min={props.limits.minimum}
      max={props.limits.maximum}
      className="w-full sm:w-28"
      value={draft ?? String(props.value)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") commit();
        if (event.key === "Escape" && draft !== null) {
          // An unhandled Escape closes the settings page, and the blur that follows would save.
          event.preventDefault();
          event.stopPropagation();
          setDraft(null);
        }
      }}
      aria-label={props.ariaLabel}
    />
  );
}

function AdvisorModelPicker(props: {
  selection: ModelSelection | null;
  ariaLabel: string;
  onChange: (selection: ModelSelection) => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const { environment, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, target?.projectId ?? null);
  const disabledReason = useScopedModelDisabledReason("defaultModelSelection", settings, entries);
  const instanceId =
    props.selection?.instanceId ??
    entries.find((entry) => entry.enabled && entry.isAvailable)?.instanceId ??
    entries[0]?.instanceId ??
    ("" as ProviderInstanceId);
  const model = props.selection?.model ?? "";
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          instanceId,
          model,
        )}
        isComposerOwned={false}
        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
        triggerAriaLabel={props.ariaLabel}
        {...(props.selection === null ? { triggerLabel: gt`Choose a model` } : {})}
        getModelDisabledReason={disabledReason}
        onInstanceModelChange={(nextInstanceId, nextModel) => {
          const reason = disabledReason(nextInstanceId, nextModel);
          if (reason) {
            toastManager.add({ type: "error", title: gt`Model not saved`, description: reason });
            return;
          }
          props.onChange(pickModelSelection(props.selection, nextInstanceId, nextModel));
        }}
      />
      {props.selection !== null && entry ? (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={props.selection.model}
          modelOptions={props.selection.options ?? []}
          allowPromptInjectedEffort={false}
          includePlanAgent={selectsPlanAgent(props.selection.options)}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onModelOptionsChange={(options) =>
            props.selection &&
            props.onChange(
              createModelSelection(props.selection.instanceId, props.selection.model, options),
            )
          }
        />
      ) : null}
    </div>
  );
}

function AdvisorPromptRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const prompt = resolveAdvisorSettings(settings.advisor).prompt;
  const [draft, setDraft] = useState<string | null>(null);
  const row = setting("advisor-prompt");
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    const next = draft.trim();
    if (next !== prompt) updateSettings({ advisor: { prompt: next } });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["advisor"]}
      {...row}
      description={gt`What the advisor is told about its job. Empty uses the built-in prompt shown here.`}
      resetAction={
        prompt !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Reset the advisor prompt to the built-in one`}
            onClick={() => {
              setDraft(null);
              updateSettings({ advisor: { prompt: "" } });
            }}
          />
        ) : null
      }
    >
      <Textarea
        className="mt-3"
        rows={5}
        maxLength={ADVISOR_LIMITS.prompt}
        value={draft ?? prompt}
        placeholder={DEFAULT_ADVISOR_PROMPT}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        aria-label={row.title}
      />
    </SettingsRow>
  );
}

export function AdvisorSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  const supported = connectedEnvironments.some(
    ({ serverConfig }) => serverConfig?.environment.capabilities.advisor === true,
  );
  if (!supported) return null;

  const advisor = resolveAdvisorSettings(settings.advisor);
  const update = (patch: AdvisorSettingsPatch) => updateSettings({ advisor: patch });
  const enabledRow = setting("advisor-enabled");
  const modelRow = setting("advisor-model");
  const helperRow = setting("advisor-helper");
  const transcriptRow = setting("advisor-transcript-tokens");
  const outputRow = setting("advisor-command-output");
  const callersRow = setting("advisor-callers");
  const warmRow = setting("advisor-reuse-warm");

  return (
    <SettingsSection id="advisor" title={gt`Advisor`}>
      <SettingsRow
        serverScoped
        settingKeys={["advisor"]}
        {...enabledRow}
        description={gt`Agents can ask another model for advice with consult_advisor. It reads a trimmed copy of the thread and answers in a subagent thread.`}
        control={
          <Switch
            checked={advisor.enabled}
            onCheckedChange={(checked) => update({ enabled: Boolean(checked) })}
            aria-label={enabledRow.title}
          />
        }
      />
      {advisor.enabled ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...modelRow}
            description={gt`The model that gives advice. An agent can name another one when it asks.`}
            control={
              <AdvisorModelPicker
                selection={advisor.target}
                ariaLabel={modelRow.title}
                onChange={(target) => update({ target })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...helperRow}
            description={gt`A cheaper model the advisor hands legwork to, such as summarizing logs or writing test code.`}
            control={
              <div className="flex flex-wrap items-center justify-end gap-2">
                {advisor.helper !== null ? (
                  <AdvisorModelPicker
                    selection={advisor.helper}
                    ariaLabel={helperRow.title}
                    onChange={(helper) => update({ helper })}
                  />
                ) : null}
                <Switch
                  checked={advisor.helper !== null}
                  disabled={advisor.helper === null && advisor.target === null}
                  onCheckedChange={(checked) => update({ helper: checked ? advisor.target : null })}
                  aria-label={helperRow.title}
                />
              </div>
            }
          />
          <AdvisorPromptRow />
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...transcriptRow}
            description={gt`Most tokens of thread history the advisor reads, newest first. One message fits about 28,000.`}
            control={
              <NumberSetting
                value={advisor.transcriptTokens}
                limits={ADVISOR_LIMITS.transcriptTokens}
                ariaLabel={transcriptRow.title}
                onCommit={(transcriptTokens) => update({ transcriptTokens })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...outputRow}
            description={gt`Characters kept from the end of each command's output in that history.`}
            control={
              <NumberSetting
                value={advisor.commandOutputChars}
                limits={ADVISOR_LIMITS.commandOutputChars}
                ariaLabel={outputRow.title}
                onCommit={(commandOutputChars) => update({ commandOutputChars })}
              />
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...callersRow}
            description={gt`An advisor never consults an advisor.`}
            control={
              <Select
                value={advisor.callers}
                onValueChange={(value) => {
                  if (value === "top-level" || value === "all") update({ callers: value });
                }}
              >
                <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={callersRow.title}>
                  <SelectValue>
                    {advisor.callers === "all" ? gt`Subagents too` : gt`Top-level threads`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value="top-level">
                    <T>Top-level threads</T>
                  </SelectItem>
                  <SelectItem value="all">
                    <T>Subagents too</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            serverScoped
            settingKeys={["advisor"]}
            {...warmRow}
            description={gt`While the advisor's prompt cache is warm, send only what changed since its last advice.`}
            control={
              <Switch
                checked={advisor.reuseWarmContext}
                onCheckedChange={(checked) => update({ reuseWarmContext: Boolean(checked) })}
                aria-label={warmRow.title}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
