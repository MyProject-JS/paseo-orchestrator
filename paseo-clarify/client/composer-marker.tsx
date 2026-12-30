import { useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { View } from "react-native";
import { clarifySettings } from "../shared/clarify";
import type { ClarifyController, ComposerEntry } from "./controller";

const HIDDEN = { display: "none" } as const;

interface ComposerMarkerProps extends Pick<ComposerEntry, "id" | "draft" | "sendText"> {
  controller: ClarifyController;
}

/** 이 입력창을 등록하고, 화면에서 위치를 찾을 보이지 않는 표식을 둡니다. */
export function ComposerMarker({ controller, id, draft, sendText }: ComposerMarkerProps) {
  const settings = useSettings(clarifySettings);
  const toast = useToast();
  const marker = useRef<View>(null);
  const latest = useRef({ settings, draft, sendText });
  latest.current = { settings, draft, sendText };

  useEffect(
    () =>
      controller.register({
        id,
        marker: () => marker.current,
        draft: {
          read: () => latest.current.draft.read(),
          write: (text) => latest.current.draft.write(text),
        },
        settings: () => (latest.current.settings.status === "ready" ? latest.current.settings.values : null),
        sendText: sendText && ((text) => latest.current.sendText!(text)),
        toast,
      }),
    [controller, id, toast, sendText === null],
  );

  return <View ref={marker} style={HIDDEN} />;
}
