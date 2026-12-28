import type { PluginClientContext } from "@getpaseo/plugin/client";
import { OrchestratorComposerPill } from "./client/composer-pill";
import { OrchestratorSettingsScreen } from "./client/settings-screen";
import { OrchestratorTimelineCard } from "./client/timeline-card";
import { orchestraTimelineSchema } from "./shared/orchestrator";

/**
 * 클라이언트 플러그인 진입점.
 * 설정 화면, 입력창 위 ON/OFF 배지, 타임라인 배정 카드를 등록합니다.
 */
export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "main",
    title: "Orchestrator",
    icon: "Workflow",
    Component: OrchestratorSettingsScreen,
  });

  const stopPill = client.addComposerPillItem({
    id: "orchestrator-pill",
    title: "Orchestrator",
    Component: OrchestratorComposerPill,
  });

  const stopTimeline = client.addTimelineRenderer({
    kind: "orchestra-route",
    version: 1,
    schema: orchestraTimelineSchema,
    Component: OrchestratorTimelineCard,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-orchestrator-settings",
    title: "Open Orchestrator settings",
    icon: "Workflow",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("main");
    },
  });

  return () => {
    stopCommand();
    stopTimeline();
    stopPill();
    stopSettings();
  };
}
