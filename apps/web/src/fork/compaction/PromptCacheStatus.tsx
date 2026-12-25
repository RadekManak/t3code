import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import { useGT } from "gt-react";
import { useSyncExternalStore } from "react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { usePrimarySettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";

export type PromptCacheDeadline = OrchestrationV2ProviderTurnTokenUsage["promptCacheDeadline"];
type Mode = "off" | "onHover" | "beforeExpiry";

const WARNING_MS = 10 * 60_000;

function cachePhase(expiresAt: number, warnBefore: boolean) {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return "expired";
  return warnBefore && remaining <= WARNING_MS ? "warning" : "warm";
}

function useCachePhase(expiresAt: number, warnBefore: boolean) {
  return useSyncExternalStore(
    (onChange) => {
      let timer: ReturnType<typeof setTimeout>;
      function schedule() {
        const phase = cachePhase(expiresAt, warnBefore);
        if (phase === "expired") return;
        const boundary = warnBefore && phase === "warm" ? expiresAt - WARNING_MS : expiresAt;
        timer = setTimeout(
          () => {
            onChange();
            schedule();
          },
          Math.max(1, boundary - Date.now()),
        );
      }
      schedule();
      return () => clearTimeout(timer);
    },
    () => cachePhase(expiresAt, warnBefore),
  );
}

function CacheStatusText({
  deadline,
  tooltip,
}: {
  readonly deadline: NonNullable<PromptCacheDeadline>;
  readonly tooltip: boolean;
}) {
  const expiresAt = Date.parse(deadline.expiresAt);
  const phase = useCachePhase(expiresAt, !tooltip);
  const locale = useFormattingLocale();
  const gt = useGT();
  const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(expiresAt);

  if (tooltip) {
    return (
      <>
        <span className="text-muted-foreground">
          {phase === "expired"
            ? gt`Cache expired at ${{ time }}`
            : gt`Cache warm until ${{ time }}`}
        </span>
        {deadline.source === "learned" && deadline.sampleCount !== undefined ? (
          <span className="text-muted-foreground">
            {gt`learned from ${{ count: deadline.sampleCount }} returns`}
          </span>
        ) : null}
      </>
    );
  }
  return phase === "warning" ? (
    <div className="min-w-0 truncate text-xs text-muted-foreground">
      {gt`Cache expires at ${{ time }}`}
    </div>
  ) : null;
}

export function PromptCacheStatus({
  deadline,
  mode,
}: {
  readonly deadline: PromptCacheDeadline;
  readonly mode: Exclude<Mode, "off">;
}) {
  const setting = usePrimarySettings((settings) => settings.promptCacheStatus);
  return setting === mode &&
    deadline !== undefined &&
    Number.isFinite(Date.parse(deadline.expiresAt)) ? (
    <CacheStatusText deadline={deadline} tooltip={mode === "onHover"} />
  ) : null;
}

export function PromptCacheStatusSelect({
  value,
  onChange,
}: {
  readonly value: Mode | undefined;
  readonly onChange: (value: Mode) => void;
}) {
  const gt = useGT();
  const labels = {
    off: gt({ context: "prompt cache status mode" })`Off`,
    onHover: gt`On hover`,
    beforeExpiry: gt`Before it expires`,
  };
  return (
    <Select
      value={value ?? "off"}
      onValueChange={(next) => {
        if (next === "off" || next === "onHover" || next === "beforeExpiry") onChange(next);
      }}
    >
      <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={gt`Show prompt cache status`}>
        <SelectValue>{labels[value ?? "off"]}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value="off">{labels.off}</SelectItem>
        <SelectItem value="onHover">{labels.onHover}</SelectItem>
        <SelectItem value="beforeExpiry">{labels.beforeExpiry}</SelectItem>
      </SelectPopup>
    </Select>
  );
}
