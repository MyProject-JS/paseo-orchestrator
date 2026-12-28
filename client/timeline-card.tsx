import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";
import type { OrchestraTimelineData } from "../shared/orchestrator";

/**
 * 부모 에이전트 타임라인에 배정/폴백/추천-실제 차이 결과를 한 줄 배지로 렌더링합니다.
 */
export function OrchestratorTimelineCard({
  item,
  theme,
}: PluginTimelineItemProps<OrchestraTimelineData>) {
  const smFont = theme.fontSize?.sm ?? 12;
  const data = item.data;
  const hasMismatch = Boolean(
    data.recommendedProviderModel && data.recommendedProviderModel !== data.providerModel,
  );

  const styles = useMemo(
    () => ({
      card: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        marginVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor:
          data.unverifiedDirectCreate || data.fallbackReason || hasMismatch
            ? theme.colors.statusWarning
            : theme.colors.border,
        gap: 2,
      },
      mainLine: {
        color: theme.colors.foreground,
        fontSize: smFont,
        fontWeight: "500" as const,
      },
      subLine: {
        color: theme.colors.foregroundMuted,
        fontSize: smFont,
      },
    }),
    [theme, smFont, data.unverifiedDirectCreate, data.fallbackReason, hasMismatch],
  );

  const modelText = hasMismatch
    ? `추천 ${data.recommendedProviderModel} → 실제 ${data.providerModel}`
    : data.providerModel;

  const summary = data.unverifiedDirectCreate
    ? `[오케스트라 미경유] ${data.providerModel} — ${data.workerTitle}`
    : `[${data.categoryLabel}] ${data.rank ? `${data.rank}순위 ` : ""}${modelText} 배정됨 — ${data.workerTitle}`;

  return (
    <View style={styles.card}>
      <Text style={styles.mainLine}>{summary}</Text>
      {data.fallbackReason ? (
        <Text style={styles.subLine}>폴백 사유: {data.fallbackReason}</Text>
      ) : null}
    </View>
  );
}
