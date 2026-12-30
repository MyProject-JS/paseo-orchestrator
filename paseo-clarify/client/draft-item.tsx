import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { useComposer } from "@getpaseo/plugin/client";
import { Action, Toggle } from "@getpaseo/plugin/client/ui";
import { useId, useRef } from "react";
import { ComposerMarker } from "./composer-marker";
import type { ClarifyController } from "./controller";
import { ICON, TITLE } from "./pill";
import { useSettingsEditor } from "./use-settings-editor";
import { hasKeyboard } from "./web";

/** 에이전트가 아직 없는 새 대화 입력창의 버튼. 대화가 시작되면 입력창 위의 버튼이 대신합니다. */
export function createDraftItem(controller: ClarifyController) {
  return function DraftItem(_props: PluginComposerItemProps) {
    const id = useId();
    const composer = useComposer();
    const latest = useRef(composer);
    latest.current = composer;
    const { settings, update } = useSettingsEditor();

    if (composer.context === "agent" || settings.status !== "ready") return null;

    return (
      <>
        <ComposerMarker
          controller={controller}
          id={id}
          draft={{
            read: () => latest.current.prompt,
            write: (text) => latest.current.setPrompt(text),
          }}
          sendText={null}
        />
        {hasKeyboard() ? (
          <Toggle
            title={TITLE}
            icon={ICON}
            value={settings.values.enabled}
            onValueChange={({ value }) => update({ enabled: value })}
          />
        ) : (
          <Action title={TITLE} icon={ICON} onPress={() => controller.preview(id)} />
        )}
      </>
    );
  };
}
