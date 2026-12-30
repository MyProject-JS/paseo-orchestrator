import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ClarifyController } from "./client/controller";
import { createDraftItem } from "./client/draft-item";
import { createClarifyPill, ICON, TITLE } from "./client/pill";
import { ClarifySettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new ClarifyController(client);
  const stops = [
    client.addSettingsScreen({ id: "main", title: TITLE, icon: ICON, Component: ClarifySettingsScreen }),
    client.addComposerPillItem({ id: "clarify", title: TITLE, Component: createClarifyPill(controller) }),
    client.addComposerItem({ id: "clarify", Component: createDraftItem(controller) }),
    controller.start(),
  ];
  return () => {
    for (const stop of stops) void stop();
  };
}
