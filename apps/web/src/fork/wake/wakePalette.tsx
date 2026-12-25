import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { PowerIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { environmentPresentations } from "~/state/presentation";
import { wakeEnvironment } from "./wakeState";
import { sendWakeFrom } from "./wakeSend";

const offlineRoutes = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom).values()].some(
    (machine) => machine.connection.phase !== "connected",
  )
    ? get(wakeEnvironment.routesAtom)
    : [],
);

export function useWakePaletteItems(): CommandPaletteActionItem[] {
  const gt = useGT();
  const routes = useAtomValue(offlineRoutes);
  const machines = useAtomValue(environmentPresentations.presentationsAtom);
  return [...machines].flatMap(([id, machine]): CommandPaletteActionItem[] => {
    if (machine.connection.phase === "connected") return [];
    const waker = routes.find(({ settings }) => settings.wakeable.includes(id));
    if (waker === undefined) return [];
    const label = machine.entry.target.label;
    return [
      {
        kind: "action",
        value: `action:wake-environment:${id}`,
        searchTerms: ["wake", "sleep", "wake-on-lan", label],
        title: gt`Wake ${{ label }}`,
        icon: <PowerIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          const wake = await sendWakeFrom(waker.environmentId, id);
          if (wake._tag === "Failure") throw squashAtomCommandFailure(wake);
        },
      },
    ];
  });
}
