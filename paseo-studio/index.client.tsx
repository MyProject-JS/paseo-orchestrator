import type { PluginClientContext } from "@getpaseo/plugin/client";
import { StudioPill } from "./client/composer-pill";
import { ProjectCard } from "./client/project-card";
import { StudioSettingsScreen } from "./client/settings-screen";
import { PROJECT_CARD_KIND, PROJECT_CARD_VERSION, projectCardSchema } from "./shared/studio";

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "main",
    title: "Studio",
    icon: "Network",
    Component: StudioSettingsScreen,
  });
  const stopPill = client.addComposerPillItem({
    id: "studio-toggle",
    title: "Studio",
    Component: StudioPill,
  });
  const stopCard = client.addTimelineRenderer({
    kind: PROJECT_CARD_KIND,
    version: PROJECT_CARD_VERSION,
    schema: projectCardSchema,
    Component: ProjectCard,
  });
  return () => {
    void stopCard();
    void stopPill();
    void stopSettings();
  };
}
