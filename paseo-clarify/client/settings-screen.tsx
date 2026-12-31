import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useRef, useState } from "react";
import { Text } from "react-native";
import {
  listModelsRpc,
  MAX_RANKS,
  REWRITE_STYLES,
  saveKeyRpc,
  statusRpc,
  testModelRpc,
  type ClarifySettings,
  type ModelOption,
  type RewriteStyle,
} from "../shared/clarify";
import {
  ENGINE_IDS,
  ENGINE_PRESETS,
  HTTP_ENGINE_IDS,
  modelKey,
  modelLabel,
  parseModelKey,
  presetModel,
  type HttpEngineId,
  type ModelRef,
} from "../shared/engines";
import { TYPING_DELAY_MS, useSettingsEditor } from "./use-settings-editor";

const UNUSED = "none";
const NO_MODEL = { value: UNUSED, label: "사용 안 함" };
const NOTICE_MS = 6_000;
const LENGTH_OPTIONS = [300, 500, 1000, 2000, 4000];
const TIMEOUT_OPTIONS = [3, 5, 8, 12, 20];
const SEND_KEYS = [
  { value: "enter", label: "Enter" },
  { value: "mod-enter", label: "Ctrl+Enter" },
] as const;

const STYLE_TEXTS: Readonly<Record<RewriteStyle, { label: string; hint: string }>> = {
  organize: {
    label: "하려는 말까지 정리",
    hint: "오타를 고치고 군말을 덜어, 할 말이 여럿이면 한 줄에 하나씩 나누어 적습니다. 하지 않은 말은 보태지 않습니다.",
  },
  fix: { label: "오타와 문장만", hint: "오타와 띄어쓰기, 어색한 문장만 고칩니다." },
};
const STYLE_OPTIONS = REWRITE_STYLES.map((value) => ({ value, label: STYLE_TEXTS[value].label }));

type Update = ReturnType<typeof useSettingsEditor>["update"];
type TestResult = { ok: boolean; message: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toOptions(values: readonly number[], unit: string) {
  return values.map((value) => ({ value: String(value), label: `${value.toLocaleString()}${unit}` }));
}

function GeneralSection({ values, update }: { values: ClarifySettings; update: Update }) {
  return (
    <SettingsSection title="정리하는 방법">
      <SettingsCard>
        <SettingsSwitch
          label="보내기 전에 정리하기"
          hint="전송 단축키를 누르면 글을 정리한 뒤 바로 보냅니다. Alt를 함께 누르거나 보내기 단추를 누르면 원문을 그대로 보냅니다."
          value={values.enabled}
          onValueChange={(enabled) => update({ enabled })}
        />
        <SettingsSelect
          label="정리하는 정도"
          hint={STYLE_TEXTS[values.style].hint}
          value={values.style}
          options={STYLE_OPTIONS}
          onValueChange={(style) => update({ style })}
        />
        {values.style === "organize" ? (
          <SettingsSwitch
            label="앞 대화 읽기"
            hint="‘2번’이나 ‘아까 그 버튼’처럼 앞 대화를 가리키는 말이 있을 때만, 최근 대화를 모델에 함께 보내 무엇인지 괄호로 적습니다. 파일 경로와 비밀번호로 보이는 부분은 가립니다."
            value={values.readsTalk}
            onValueChange={(readsTalk) => update({ readsTalk })}
          />
        ) : null}
        <SettingsSwitch
          label="원문 함께 보내기"
          hint="정리한 글 아래에 원문을 붙여, 잘못 정리한 곳이 있어도 에이전트가 뜻을 확인할 수 있게 합니다."
          value={values.attachOriginal}
          onValueChange={(attachOriginal) => update({ attachOriginal })}
        />
        <SettingsSelect
          label="전송 단축키"
          hint="Paseo의 ‘채팅 및 패널’ 설정에 있는 전송 단축키와 같은 것으로 고르십시오."
          value={values.sendKey}
          options={SEND_KEYS}
          onValueChange={(sendKey) => update({ sendKey })}
        />
        <SettingsSelect
          label="정리할 글의 최대 길이"
          hint="이보다 긴 글은 붙여 넣은 자료로 보고 그대로 보냅니다."
          value={String(values.maxLength)}
          options={toOptions(LENGTH_OPTIONS, "자")}
          onValueChange={(value) => update({ maxLength: Number(value) })}
        />
        <SettingsSelect
          label="기다리는 시간"
          hint="이 시간 안에 정리하지 못하면 원문을 그대로 보냅니다."
          value={String(values.timeoutSeconds)}
          options={toOptions(TIMEOUT_OPTIONS, "초")}
          onValueChange={(value) => update({ timeoutSeconds: Number(value) })}
        />
        <SettingsInput
          label="자주 쓰는 말"
          hint="제품 이름이나 전문 용어를 쉼표로 나누어 적으면 그 표기에 맞추어 고칩니다."
          initialValue={values.glossary}
          placeholder="파세오, 크래프톤, 리액트"
          onChangeText={(glossary) => update({ glossary }, TYPING_DELAY_MS)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

interface RankSectionProps {
  ranks: readonly ModelRef[];
  listed: readonly ModelOption[];
  problems: ReadonlyMap<string, string>;
  update: Update;
}

function RankSection({ ranks, listed, problems, update }: RankSectionProps) {
  const testModel = useRpc(testModelRpc);
  const [isTesting, setIsTesting] = useState(false);
  const [results, setResults] = useState<ReadonlyMap<string, TestResult>>(new Map());

  const options = useMemo(() => {
    const presets = ENGINE_IDS.map(presetModel).filter(({ model }) => model);
    const all: ModelOption[] = [
      ...[...presets, ...ranks].map((ref) => ({ ...ref, label: modelLabel(ref) })),
      ...listed,
      { ...presetModel("custom"), label: `${ENGINE_PRESETS.custom.label} · 이름 입력` },
    ];
    return [...new Map(all.map((option) => [modelKey(option), option.label]))].map(([value, label]) => ({ value, label }));
  }, [listed, ranks]);

  const setRank = (index: number, ref: ModelRef | undefined, delayMs?: number) => {
    const next: (ModelRef | undefined)[] = [...ranks];
    // 다른 순위에 있던 모델을 고르면 두 순위를 맞바꿉니다.
    const same = ref ? next.findIndex((item) => item && modelKey(item) === modelKey(ref)) : -1;
    if (same >= 0) next[same] = next[index];
    next[index] = ref;
    update({ ranks: next.filter((item) => item !== undefined) }, delayMs);
  };

  const testAll = async () => {
    setIsTesting(true);
    setResults(new Map());
    await Promise.all(
      ranks.map(async (ref) => {
        const result = await testModel(ref).catch((error) => ({ ok: false, message: messageOf(error) }));
        setResults((current) => new Map(current).set(modelKey(ref), result));
      }),
    );
    setIsTesting(false);
  };

  return (
    <SettingsSection title="모델 순위">
      <SettingsCard>
        {Array.from({ length: MAX_RANKS }, (_, index) => {
          const ref = ranks[index];
          const key = ref ? modelKey(ref) : UNUSED;
          const result = results.get(key);
          const needsName = ref?.engine === "custom" && !listed.some((option) => modelKey(option) === key);
          const order = index === 0 ? "가장 먼저 쓰는 모델입니다." : "앞 순위가 안 되면 바로 씁니다.";
          return (
            <Fragment key={index}>
              <SettingsSelect
                label={`${index + 1}순위`}
                hint={result?.ok ? result.message : ref?.engine === "claude" ? `${order} ${ENGINE_PRESETS.claude.note}` : order}
                error={result ? (result.ok ? null : result.message) : problems.get(key)}
                value={key}
                options={index === 0 ? options : [NO_MODEL, ...options]}
                disabled={index > ranks.length}
                onValueChange={(value) => setRank(index, value === UNUSED ? undefined : parseModelKey(value))}
              />
              {needsName ? (
                <SettingsInput
                  label={`${index + 1}순위 모델 이름`}
                  hint="아래의 ‘직접 지정’에 주소를 적으면 그 서비스의 모델이 목록에 나타납니다. 나타나지 않으면 이름을 직접 적으십시오."
                  initialValue={ref.model}
                  onChangeText={(model) => setRank(index, { engine: "custom", model: model.trim() }, TYPING_DELAY_MS)}
                />
              ) : null}
            </Fragment>
          );
        })}
        <SettingsAction
          label="연결 확인"
          hint="순위에 있는 모델에 짧은 예문을 보내 답과 걸린 시간을 확인합니다."
          actionLabel={isTesting ? "확인하는 중" : "확인"}
          disabled={isTesting || ranks.length === 0}
          onPress={() => void testAll()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

interface ServiceSectionProps {
  engine: HttpEngineId;
  hasKey: boolean;
  addresses: ClarifySettings["addresses"];
  update: Update;
  onKeySaved(): void;
}

function ServiceSection({ engine, hasKey, addresses, update, onKeySaved }: ServiceSectionProps) {
  const { label, keyPage, note, needsKey } = ENGINE_PRESETS[engine];
  const saveKey = useRpc(saveKeyRpc);
  const testModel = useRpc(testModelRpc);
  const toast = useToast();
  const input = useRef<SettingsInputHandle>(null);
  const [key, setKey] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const save = async (value: string) => {
    setIsSaving(true);
    try {
      const { problem } = await saveKey({ engine, key: value });
      if (problem) throw new Error(problem);
      input.current?.replaceText("");
      setKey("");
      onKeySaved();
      const model = presetModel(engine);
      const result = value && model.model ? await testModel(model) : null;
      if (result && !result.ok) throw new Error(`키를 저장했지만 쓸 수 없습니다. ${result.message}`);
      const done = `${label} 키를 ${value ? "저장했습니다" : "지웠습니다"}.`;
      toast.show(result ? `${done} ${result.message}` : done, { variant: "success", durationMs: NOTICE_MS });
    } catch (error) {
      toast.show(messageOf(error), { variant: "error", durationMs: NOTICE_MS });
    } finally {
      setIsSaving(false);
    }
  };

  const isEmpty = key.trim() === "";
  return (
    <SettingsSection title={label}>
      <SettingsCard>
        {engine === "custom" ? (
          <SettingsInput
            label="주소"
            hint={note}
            initialValue={addresses[engine] ?? ""}
            placeholder="http://127.0.0.1:11434/v1"
            onChangeText={(address) => update({ addresses: { ...addresses, [engine]: address.trim() } }, TYPING_DELAY_MS)}
          />
        ) : null}
        <SettingsInput
          ref={input}
          label="API 키"
          hint={engine === "custom" ? "키가 필요한 서비스일 때만 적으십시오." : note}
          secureTextEntry
          placeholder={hasKey ? "새 키를 붙여 넣으십시오." : "키를 붙여 넣으십시오."}
          onChangeText={setKey}
        />
        <SettingsAction
          label={hasKey ? "키가 저장되어 있습니다" : needsKey ? "키가 없습니다" : "저장한 키가 없습니다"}
          hint="키는 이 PC의 플러그인 전용 파일에만 저장합니다."
          actionLabel={isSaving ? "확인하는 중" : hasKey && isEmpty ? "지우기" : "저장"}
          disabled={isSaving || (!hasKey && isEmpty)}
          onPress={() => void save(key.trim())}
        />
        {keyPage ? (
          <SettingsAction
            label="키 발급"
            hint="브라우저에서 발급 화면을 엽니다."
            actionLabel="열기"
            onPress={() => void openExternalUrl(keyPage)}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

export function ClarifySettingsScreen({ theme }: PluginSurfaceProps) {
  const { settings, update } = useSettingsEditor();
  const readStatus = useRpc(statusRpc);
  const listModels = useRpc(listModelsRpc);
  const queries = useQueryClient();
  const revision = settings.status === "ready" ? settings.revision : "";
  const status = useQuery({ queryKey: ["status", revision], queryFn: () => readStatus({}), placeholderData: (previous) => previous });
  const addresses = settings.status === "ready" ? settings.values.addresses : {};
  const models = useQuery({
    queryKey: ["models", addresses],
    queryFn: () => listModels({}),
    placeholderData: (previous) => previous,
  });

  const problems = useMemo(
    () => new Map((status.data?.problems ?? []).map(({ reason, ...ref }) => [modelKey(ref), reason])),
    [status.data],
  );

  if (settings.status !== "ready") {
    return (
      <Text style={{ padding: 16, color: theme.colors.foregroundMuted }}>
        {settings.status === "loading" ? "설정을 불러오는 중입니다." : `설정을 읽지 못했습니다: ${settings.error}`}
      </Text>
    );
  }

  const { values, saveError } = settings;
  const refresh = () => void queries.invalidateQueries();

  return (
    <ScrollView>
      {saveError ? <Text style={{ padding: 16, color: theme.colors.statusDanger }}>{saveError}</Text> : null}
      <RankSection ranks={values.ranks} listed={models.data?.models ?? []} problems={problems} update={update} />
      {HTTP_ENGINE_IDS.map((engine) => (
        <ServiceSection
          key={engine}
          engine={engine}
          hasKey={status.data?.enginesWithKey.includes(engine) ?? false}
          addresses={values.addresses}
          update={update}
          onKeySaved={refresh}
        />
      ))}
      <GeneralSection values={values} update={update} />
    </ScrollView>
  );
}
