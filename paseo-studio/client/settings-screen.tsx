import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { studioSettings, type StudioSettings } from "../shared/studio";

type NumericSetting = "maxConcurrent" | "maxAttempts" | "maxRounds";

const NUMERIC_SETTINGS: { key: NumericSetting; label: string; hint: string; options: number[] }[] = [
  {
    key: "maxConcurrent",
    label: "동시에 실행할 에이전트 수",
    hint: "팀장과 작업자를 합한 수입니다. 늘리면 빨라지지만 사용 한도를 더 빨리 씁니다.",
    options: [1, 2, 3, 4, 6, 8, 12],
  },
  {
    key: "maxAttempts",
    label: "작업당 시도 횟수",
    hint: "오류가 나면 다음 순위 모델로 다시 시도합니다.",
    options: [1, 2, 3, 4],
  },
  {
    key: "maxRounds",
    label: "분야당 작업 제출 횟수",
    hint: "팀장이 결과를 검토한 뒤 작업을 추가할 수 있는 횟수입니다.",
    options: [1, 2, 3, 4, 5, 6],
  },
];

export function StudioSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(studioSettings);

  if (settings.status !== "ready") {
    return (
      <Text style={{ padding: 16, color: theme.colors.foregroundMuted }}>
        {settings.status === "loading" ? "설정을 불러오는 중입니다." : `설정을 읽지 못했습니다: ${settings.error}`}
      </Text>
    );
  }

  const { values, revision, saving, saveError } = settings;
  const update = (patch: Partial<StudioSettings>) => void settings.save({ ...values, ...patch }, revision);

  return (
    <ScrollView>
      <SettingsSection title="Studio">
        <SettingsCard>
          <SettingsSwitch
            label="큰 제작 요청을 팀으로 나누기"
            hint="새로 열거나 다시 연 대화부터 적용됩니다. 승인하기 전에는 하위 에이전트를 실행하지 않습니다."
            value={values.enabled}
            disabled={saving}
            onValueChange={(enabled) => update({ enabled })}
          />
          {NUMERIC_SETTINGS.map(({ key, label, hint, options }) => (
            <SettingsSelect
              key={key}
              label={label}
              hint={hint}
              value={String(values[key])}
              options={options.map((option) => ({ label: String(option), value: String(option) }))}
              disabled={saving}
              onValueChange={(value) => update({ [key]: Number(value) })}
            />
          ))}
        </SettingsCard>
        {saveError ? <Text style={{ color: theme.colors.statusDanger }}>{saveError}</Text> : null}
      </SettingsSection>
    </ScrollView>
  );
}
