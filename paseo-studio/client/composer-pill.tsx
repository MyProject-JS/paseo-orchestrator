import type { PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, useToast } from "@getpaseo/plugin/client/ui";
import { isActiveIn, refreshAgentRpc, studioSettings } from "../shared/studio";

/** 현재 워크스페이스에서 Studio를 켜고 끄는 입력창 위 버튼입니다. */
export function StudioPill({ workspaceId, agentId }: PluginComposerPillItemProps) {
  const settings = useSettings(studioSettings);
  const refreshAgent = useRpc(refreshAgentRpc);
  const toast = useToast();
  const isSubagent = useAgent(agentId, (agent) => Boolean(agent.parentAgentId));

  if (!workspaceId || !agentId || isSubagent || settings.status !== "ready") {
    return null;
  }

  const { values, revision, saving } = settings;
  const active = isActiveIn(values, workspaceId);

  const toggle = async () => {
    const others = values.enabledWorkspaceIds.filter((id) => id !== workspaceId);
    const enabledWorkspaceIds = active ? others : [...others, workspaceId];
    if (!(await settings.save({ ...values, enabledWorkspaceIds }, revision))) {
      toast.error("Studio 설정을 저장하지 못했습니다. 다시 눌러 주십시오.");
      return;
    }
    const state = active ? "껐습니다" : "켰습니다";
    try {
      const { applied } = await refreshAgent({ agentId });
      toast.show(
        applied
          ? `이 워크스페이스에서 Studio를 ${state}.`
          : `이 워크스페이스에서 Studio를 ${state}. 이 대화에는 진행 중인 응답이 끝나면 적용됩니다.`,
        { variant: "success" },
      );
    } catch (error) {
      toast.error(
        `Studio를 ${state}. 다만 이 대화에는 적용하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return (
    <ComposerPill
      icon="Network"
      label={active ? "Studio 켜짐" : "Studio 꺼짐"}
      title={active ? "이 워크스페이스에서 Studio 끄기" : "이 워크스페이스에서 Studio 켜기"}
      disabled={saving}
      onPress={toggle}
    />
  );
}
