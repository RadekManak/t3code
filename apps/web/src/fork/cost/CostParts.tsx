import "./makerColors.css";

import {
  formatCost,
  formatDelegateUsd,
  type CostFlags,
  type CostQualifier,
} from "@t3tools/client-runtime/fork/threadCost";
import { modelMaker, type ModelMaker } from "@t3tools/client-runtime/fork/turnModel";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";

export const MAKER_BACKGROUND: Record<ModelMaker, string> = {
  anthropic: "bg-[var(--fork-maker-anthropic)]",
  google: "bg-[var(--fork-maker-google)]",
  openai: "bg-[var(--fork-maker-openai)]",
  other: "bg-[var(--fork-maker-other)]",
};

export function MakerDot({ model, className }: { model: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        MAKER_BACKGROUND[modelMaker(model)],
        className,
      )}
    />
  );
}

function useQualifierLabel() {
  const gt = useGT();
  return (qualifier: CostQualifier | null): string | null => {
    switch (qualifier) {
      case "unpriced":
        return gt`No price for this model. Add one in Settings → Usage → Model prices.`;
      case "partial":
        return gt`Some usage was not reported, so this is at least the amount shown.`;
      case "approximate":
        return gt`Includes subagent usage priced without a cache split.`;
      case "estimate":
        return gt`API-equivalent estimate at current model prices.`;
      case null:
        return null;
    }
  };
}

/** An amount with its trust marker; the marker's meaning shows on hover. */
export function CostAmount({
  usd,
  flags,
  delegatesUsd = 0,
  total = false,
  className,
}: {
  usd: number;
  flags: CostFlags;
  delegatesUsd?: number;
  total?: boolean;
  className?: string;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const labelFor = useQualifierLabel();
  const { text, qualifier } = formatCost(usd, flags, { total, ...(locale ? { locale } : {}) });
  const delegates = formatDelegateUsd(delegatesUsd, locale);
  const label = labelFor(qualifier);
  const content = (
    <>
      {text}
      {delegates ? <span className="ms-1 text-muted-foreground/70">{delegates}</span> : null}
    </>
  );
  const tooltip = [label, delegates ? gt`${{ delegates }} for delegated threads.` : null]
    .filter(Boolean)
    .join(" ");
  if (!tooltip) return <span className={cn("tabular-nums", className)}>{content}</span>;
  return (
    <SharedTooltipTrigger
      render={<span className={cn("tabular-nums", className)} />}
      label={tooltip}
    >
      {content}
    </SharedTooltipTrigger>
  );
}
