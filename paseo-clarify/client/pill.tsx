import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { useComposers, usePaseo, useSettings } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMemo, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { clarifySettings, type ClarifyResult } from "../shared/clarify";
import { modelLabel } from "../shared/engines";
import { ComposerMarker } from "./composer-marker";
import type { ClarifyController } from "./controller";
import { useSettingsEditor } from "./use-settings-editor";
import { hasKeyboard } from "./web";

export const TITLE = "오타 정리";
export const ICON = "SpellCheck";

/** SettingsSwitch가 스스로 두는 좌우 여백 */
const SWITCH_INSET = 16;

type Theme = PluginComposerPillItemProps["theme"];

function createStyles(theme: Theme) {
  const small = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  return {
    body: { paddingBottom: 14 },
    section: { paddingHorizontal: SWITCH_INSET, paddingBottom: 14, gap: 4 },
    text: { color: theme.colors.foreground, fontSize: base },
    muted: { color: theme.colors.foregroundMuted, fontSize: small },
    warning: { color: theme.colors.statusWarning, fontSize: small },
    buttons: { flexDirection: "row" as const, gap: 8, paddingHorizontal: SWITCH_INSET },
    button: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
  };
}

type Styles = ReturnType<typeof createStyles>;

function LastResult({ styles, source, result }: { styles: Styles; source: string; result: ClarifyResult }) {
  if (result.status === "failed") {
    return <Text style={styles.warning}>고치지 못해 원문을 그대로 썼습니다. {result.reason}</Text>;
  }
  const { text, model, elapsedMs, skipped } = result;
  return (
    <>
      <Text style={styles.muted}>{source}</Text>
      <Text style={styles.text}>{text}</Text>
      {model ? (
        <Text style={styles.muted}>
          {modelLabel(model)}, {(elapsedMs / 1000).toFixed(1)}초
        </Text>
      ) : null}
      {skipped.length > 0 ? <Text style={styles.warning}>앞 순위를 쓰지 못했습니다. {skipped.join(" ")}</Text> : null}
    </>
  );
}

function createPopover(controller: ClarifyController) {
  return function ClarifyPopover({ theme, agentId, close }: PluginComposerPillPopoverProps) {
    const { flow } = controller;
    const { settings, update } = useSettingsEditor();
    const lastRun = useSyncExternalStore(flow.subscribe, () => flow.lastRun(agentId));
    const styles = useMemo(() => createStyles(theme), [theme]);

    const act = (action: () => void) => () => {
      close();
      action();
    };

    return (
      <ScrollView contentContainerStyle={styles.body}>
        {settings.status === "ready" ? (
          <SettingsSwitch
            label="보내기 전에 고치기"
            hint="Alt를 누른 채 보내거나 보내기 단추를 누르면 원문을 그대로 보냅니다. 기다리는 중에 한 번 더 보내기를 눌러도 원문이 바로 나갑니다."
            value={settings.values.enabled}
            onValueChange={(enabled) => update({ enabled })}
          />
        ) : null}
        {lastRun ? (
          <View style={styles.section}>
            <Text style={styles.muted}>마지막으로 고친 글</Text>
            <LastResult styles={styles} {...lastRun} />
          </View>
        ) : null}
        <View style={styles.buttons}>
          <Pressable accessibilityRole="button" style={styles.button} onPress={act(() => void controller.preview(agentId))}>
            <Text style={styles.text}>보내지 않고 고치기</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.button} onPress={act(() => controller.openSettings())}>
            <Text style={styles.text}>모델과 키 설정</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  };
}

/** 대화 입력창 위의 버튼. 자판이 있으면 창을 열고, 터치 화면에서는 입력한 글을 바로 고칩니다. */
export function createClarifyPill(controller: ClarifyController) {
  const { flow } = controller;
  const Popover = createPopover(controller);

  return function ClarifyPill({ agentId, openPopover }: PluginComposerPillItemProps) {
    const paseo = usePaseo();
    const settings = useSettings(clarifySettings);
    const [composer] = useComposers({ agentId });
    const isWorking = useSyncExternalStore(flow.subscribe, () => flow.isWorking(agentId));

    if (!agentId || !composer || settings.status !== "ready") return null;

    const isTouch = !hasKeyboard();
    const isFixed = isTouch && flow.originalOf(composer.prompt) !== null;
    const isOff = !isTouch && !settings.values.enabled;
    const label = isWorking ? "고치는 중" : isFixed ? "원문으로 되돌리기" : isOff ? `${TITLE} 꺼짐` : TITLE;

    return (
      <>
        <ComposerMarker
          controller={controller}
          id={agentId}
          draft={{
            read: () => controller.composer(agentId)?.prompt ?? "",
            write: (text) => controller.composer(agentId)?.setPrompt(text),
          }}
          sendText={(text) => paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" })}
        />
        <ComposerPill
          icon={ICON}
          label={label}
          title={isTouch ? "입력한 글의 오타를 고칩니다" : "오타 정리 상태와 마지막 결과를 봅니다"}
          onPress={() => (isTouch ? controller.preview(agentId) : openPopover(Popover))}
        />
      </>
    );
  };
}
