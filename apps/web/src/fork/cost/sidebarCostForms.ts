import type {
  SidebarRowItemForm,
  SidebarRowItemId,
} from "@t3tools/client-runtime/thread-row-layout";
import { useGT } from "gt-react";
import { CircleDollarSignIcon, LayersIcon } from "lucide-react";

export const COST_ITEM_ICONS = { cost: CircleDollarSignIcon, models: LayersIcon } as const;

/** The Cost and Models items reuse the shared forms under their own names. */
export function useCostFormLabel() {
  const gt = useGT();
  return (form: SidebarRowItemForm, id: SidebarRowItemId | undefined): string | null => {
    if (id === "cost") return form === "wide" ? gt`Own + delegates` : gt`Total`;
    if (id === "models") {
      return form === "wide"
        ? gt({ context: "main model name plus a count of other models" })`Main +N`
        : gt({ context: "a bar split by model maker" })`Mix bar`;
    }
    return null;
  };
}
