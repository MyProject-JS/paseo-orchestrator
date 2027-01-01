import type {
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { useAgent, useAgents, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { useCatalog } from "./use-catalog";
import {
  getShortModelName,
  groupCategories,
  isOrchestratorActiveForWorkspace,
  orchestratorSettings,
  rankCandidates,
} from "../shared/orchestrator";

function busy(agent: PluginAgentSnapshot) {
  return agent.status === "running" || agent.status === "initializing" || agent.backgroundWork?.count > 0;
}

function useWorkers(hostId: string, parentId: string, runningOnly = false) {
  return useAgents({
    hosts: [hostId],
    where: (agent) => agent.parentAgentId === parentId && !agent.background &&
      (!runningOnly || busy(agent)),
    orderBy: (a, b) => Number(busy(b)) - Number(busy(a)) || b.updatedAt.localeCompare(a.updatedAt),
  });
}

function modelName(agent: PluginAgentSnapshot) {
  return agent.model ? getShortModelName(agent.model) : agent.provider + " · 모델 확인 중";
}

function WorkerRow({ worker, theme }: {
  worker: ReturnType<typeof useWorkers>[number];
  theme: PluginComposerPillPopoverProps["theme"];
}) {
  const agent = useAgent(worker);
  if (!agent) return null;
  const status = agent.status === "error" ? "오류"
    : agent.attentionReason === "permission" ? "승인 대기"
    : agent.status === "initializing" ? "시작 중"
    : agent.status === "running" ? "작업 중"
    : agent.backgroundWork?.count ? "백그라운드 작업 중"
    : agent.status === "closed" ? "종료"
    : agent.attentionReason === "finished" ? "작업 종료" : "대기";
  const rank = agent.labels["orchestra.rank"];
  const category = agent.labels["orchestra.category_label"];
  return (
    <View style={{ gap: 3, paddingVertical: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: theme.fontSize?.base ?? 14 }}>
        {modelName(agent)} · {status}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
        {[category, rank && rank + "순위", agent.title].filter(Boolean).join(" · ")}
      </Text>
    </View>
  );
}

/**
 * 팝오버를 열어 현재 워크스페이스의 오케스트라 ON/OFF 전환 및 순위 요약을 보여줍니다.
 */
function OrchestratorPopover({
  theme,
  host,
  agentId,
  workspaceId,
  close,
}: PluginComposerPillPopoverProps) {
  const settings = useSettings(orchestratorSettings);
  const workers = useWorkers(host.id, agentId);
  const mainModel = useAgent(agentId, modelName);
  const catalog = useCatalog(host.id, settings).data;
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
        <Text style={styles.groupTitle}>이 대화의 담당 모델</Text>
        <Text style={styles.catLabel}>총괄 · {mainModel ?? "확인 중"}</Text>
        {workers.map((worker) => <WorkerRow key={worker.key} worker={worker} theme={theme} />)}
        {!workers.length ? <Text style={styles.hint}>위임한 작업이 없습니다.</Text> : null}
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
                  {rankCandidates(cat.candidates, catalog?.autoFallbacks[cat.id])
                    .map(({ candidate, rank, providerModel, automatic }) => {
                      const missing = unavailableModels.has(providerModel);
                      return `${rank}. ${getShortModelName(candidate.model)}${automatic ? " (자동)" : ""}${missing ? " (사용 불가)" : ""}`;
                    })
                    .join(" → ") || "후보 없음"}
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
 * 총괄 탭에서 진행 중인 작업의 모델을 표시합니다. 모델 호출이나 별도 조회는 하지 않습니다.
 */
export function OrchestratorComposerPill({
  host,
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const settings = useSettings(orchestratorSettings);
  const role = useAgent(agentId, (agent) => agent.labels?.["orchestra.role"]);
  const running = useWorkers(host.id, agentId, true);
  const first = useAgent(running[0] ?? agentId, (agent) => busy(agent) ? modelName(agent) : null);

  if (!workspaceId || !agentId || role === "worker") {
    return null;
  }

  const activeHere =
    settings.status === "ready" &&
    isOrchestratorActiveForWorkspace(settings.values, workspaceId);

  return (
    <ComposerPill
      icon="Workflow"
      label={!activeHere ? "오케스트라 OFF" : !first ? "오케스트라 ON"
        : `오케스트라 · ${first}${running.length > 1 ? " +" + (running.length - 1) : ""}`}
      title="오케스트레이터 순위 요약 및 워크스페이스 전환"
      onPress={() => openPopover(OrchestratorPopover)}
    />
  );
}
