import { useGT } from "gt-react";
import { SettingResetButton, SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Switch } from "../../components/ui/switch";

export function ShowTurnCostRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const enabled = useScopedSettings((settings) => settings.forkShowTurnCost === true);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("show-turn-cost")}
      description={gt`Show each finished turn's estimated API cost next to its model.`}
      resetAction={
        enabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset turn cost to default`}
            onClick={() => updateSettings({ forkShowTurnCost: false })}
          />
        ) : null
      }
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => updateSettings({ forkShowTurnCost: Boolean(checked) })}
          aria-label={gt`Show turn cost`}
        />
      }
    />
  );
}
