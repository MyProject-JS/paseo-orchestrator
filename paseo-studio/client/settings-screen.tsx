import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsCard,
  SettingsSection,
  SettingsRow,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { studioSettings, type StudioSettings } from "../shared/studio";

type NumericSetting = "maxConcurrent" | "maxAttempts" | "maxRounds" | "maxReviews";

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
  {
    key: "maxReviews",
    label: "독립 검수 횟수",
    hint: "완성품을 다른 회사의 모델이 실행해 보고 합격 기준별로 판정합니다. 0이면 검수하지 않습니다.",
    options: [0, 1, 2, 3, 4],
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
          <SettingsRow
            label={`켜진 워크스페이스 ${values.enabledWorkspaceIds.length}개`}
            hint="기본은 꺼짐입니다. 대화 입력창 위의 Studio 버튼으로 워크스페이스마다 켜고 끕니다."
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
