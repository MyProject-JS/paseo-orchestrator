import type {
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { useAgent, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { useCatalog } from "./use-catalog";
import {
  getShortModelName,
  groupCategories,
  isOrchestratorActiveForWorkspace,
  orchestratorSettings,
} from "../shared/orchestrator";

/**
 * 팝오버를 열어 현재 워크스페이스의 오케스트라 ON/OFF 전환 및 순위 요약을 보여줍니다.
 */
function OrchestratorPopover({
  theme,
  workspaceId,
  close,
}: PluginComposerPillPopoverProps) {
  const settings = useSettings(orchestratorSettings);
  const catalog = useCatalog(settings.status === "ready" ? settings.revision : undefined).data;
  const unavailableModels = new Set(catalog?.unavailableModels);
  const toast = useToast();

  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  const styles = useMemo(
    () => ({
      container: {
        flex: 1,
        minHeight: 0,
        padding: 12,
        gap: 10,
      },
      header: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: baseFont,
        fontWeight: "600" as const,
      },
      warningBanner: {
        padding: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        gap: 6,
      },
      warningText: {
        color: theme.colors.statusWarning,
        fontSize: smFont,
      },
      toggleButton: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      toggleButtonMuted: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      toggleTextAccent: {
        color: theme.colors.accentForeground,
        fontSize: smFont,
        fontWeight: "600" as const,
      },
      toggleTextMuted: {
        color: theme.colors.foreground,
        fontSize: smFont,
      },
      scroll: {
        flex: 1,
      },
      groupTitle: {
        paddingTop: 10,
        color: theme.colors.accent,
        fontSize: smFont,
        fontWeight: "600" as const,
      },
      row: {
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        gap: 2,
      },
      catLabel: {
        color: theme.colors.foreground,
        fontSize: baseFont,
        fontWeight: "500" as const,
      },
      chain: {
        color: theme.colors.foregroundMuted,
        fontSize: smFont,
      },
      hint: {
        color: theme.colors.foregroundMuted,
        fontSize: smFont,
      },
    }),
    [theme, baseFont, smFont],
  );

  if (settings.status !== "ready") {
    return (
      <View style={styles.container}>
        <Text style={styles.hint}>설정을 불러오는 중입니다...</Text>
      </View>
    );
  }

  const values = settings.values;
  const activeHere = isOrchestratorActiveForWorkspace(values, workspaceId);
  const includedInWorkspaceList = values.enabledWorkspaceIds.includes(workspaceId);
  const isActiveDelegation = values.delegationMode === "active";

  // 마스터 스위치(values.enabled)는 건드리지 않고 워크스페이스 목록만 토글합니다.
  const toggleWorkspace = async () => {
    const nextIds = includedInWorkspaceList
      ? values.enabledWorkspaceIds.filter((id) => id !== workspaceId)
      : Array.from(new Set([...values.enabledWorkspaceIds, workspaceId]));
    const ok = await settings.save(
      {
        ...values,
        enabledWorkspaceIds: nextIds,
      },
      settings.revision,
    );
    if (!ok) {
      toast.error("워크스페이스 설정 저장에 실패했습니다. 다시 시도해 주세요.");
    }
  };

  const toggleDelegationMode = async () => {
    const nextMode = isActiveDelegation ? "manual" : "active";
    const ok = await settings.save(
      {
        ...values,
        delegationMode: nextMode,
      },
      settings.revision,
    );
    if (ok) {
      toast.show(
        nextMode === "active"
          ? "능동 자동 분배로 전환했습니다(새 대화·다시 열기 시 반영)."
          : "수동 위임 모드로 전환했습니다(새 대화·다시 열기 시 반영).",
        { variant: "success" },
      );
    } else {
      toast.error("위임 방식 저장에 실패했습니다.");
    }
  };

  const enableMaster = async () => {
    const ok = await settings.save({ ...values, enabled: true }, settings.revision);
    if (!ok) {
      toast.error("마스터 스위치 켜기에 실패했습니다.");
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>
          오케스트라 {activeHere ? "ON" : "OFF"}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={settings.saving || values.applyToAllWorkspaces}
          style={includedInWorkspaceList ? styles.toggleButton : styles.toggleButtonMuted}
          onPress={() => void toggleWorkspace()}
        >
          <Text
            style={
              includedInWorkspaceList ? styles.toggleTextAccent : styles.toggleTextMuted
            }
          >
            {values.applyToAllWorkspaces
              ? "전체 적용 중"
              : includedInWorkspaceList
                ? "이 워크스페이스 끄기"
                : "이 워크스페이스 켜기"}
          </Text>
        </Pressable>
      </View>

      <View style={styles.header}>
        <Text style={styles.hint}>
          방식: {isActiveDelegation ? "능동 자동 분배" : "수동 위임"}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={settings.saving}
          style={styles.toggleButtonMuted}
          onPress={() => void toggleDelegationMode()}
        >
          <Text style={styles.toggleTextMuted}>
            {isActiveDelegation ? "수동으로 전환" : "능동 분배 켜기"}
          </Text>
        </Pressable>
      </View>

      {!values.enabled ? (
        <View style={styles.warningBanner}>
          <Text style={styles.warningText}>
            전체 마스터 스위치가 꺼져 있어 현재 배정이 동작하지 않습니다.
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={settings.saving}
            style={styles.toggleButton}
            onPress={() => void enableMaster()}
          >
            <Text style={styles.toggleTextAccent}>전체 마스터 켜기</Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView style={styles.scroll}>
        {groupCategories(values.categories).map((group) => (
          <View key={group.name}>
            <Text style={styles.groupTitle}>
              {group.name} ({group.categories.length})
            </Text>
            {group.categories.map((cat) => (
              <View key={cat.id} style={styles.row}>
                <Text style={styles.catLabel}>
                  {cat.label}
                  {cat.requiresLocalGpu ? " (GPU 1건)" : ""}
                </Text>
                <Text style={styles.chain}>
                  {cat.candidates
                    .map((c, i) => {
                      const missing = unavailableModels.has(`${c.provider}/${c.model}`);
                      return `${i + 1}. ${getShortModelName(c.model)}${missing ? " (사용 불가)" : ""}`;
                    })
                    .join(" → ") || "후보 없음"}
                  {catalog?.autoFallbacks[cat.id]?.length
                    ? `\n자동 예비 · ${catalog.autoFallbacks[cat.id]!.map((c) => getShortModelName(c.model)).join(" → ")}`
                    : ""}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>

      <Text style={styles.hint}>
        이미 열린 대화에 도구를 켜려면 해당 대화를 다시 열어야 적용됩니다(OFF 전환은 다음 호출부터 바로 차단).
      </Text>
      <Text style={styles.hint}>
        상세 순위 변경: Settings → Plugins → Orchestrator
      </Text>
      <Pressable
        accessibilityRole="button"
        style={styles.toggleButtonMuted}
        onPress={close}
      >
        <Text style={styles.toggleTextMuted}>닫기</Text>
      </Pressable>
    </View>
  );
}

/**
 * 입력창 위 Composer Pill 아이템.
 * 워커 에이전트 탭에서는 숨기고, 메인 에이전트 탭에서만 ON/OFF 상태를 보여줍니다.
 */
export function OrchestratorComposerPill({
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const settings = useSettings(orchestratorSettings);
  const role = useAgent(agentId, (agent) => agent.labels?.["orchestra.role"]);

  if (!workspaceId || !agentId || role === "worker") {
    return null;
  }

  const activeHere =
    settings.status === "ready" &&
    isOrchestratorActiveForWorkspace(settings.values, workspaceId);

  return (
    <ComposerPill
      icon="Workflow"
      label={activeHere ? "오케스트라 ON" : "오케스트라 OFF"}
      title="오케스트레이터 순위 요약 및 워크스페이스 전환"
      onPress={() => openPopover(OrchestratorPopover)}
    />
  );
}
