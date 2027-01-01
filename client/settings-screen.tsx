import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import { useCatalog } from "./use-catalog";
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  autoRankRpc,
  DEFAULT_CATEGORIES,
  formatQuotaSummary,
  getQuotaPoolLabel,
  getShortModelName,
  groupCategories,
  inferQuotaPool,
  orchestratorSettings,
  quotaKey,
  rankCandidates,
  resetHealthRpc,
  resolveUnattendedModeId,
  usesAutoFallbacks,
  type AutoRankCategoryResult,
  type AutoRankProviderSummary,
  type AutoRankStrategy,
  type DelegationMode,
  type OrchestratorCandidate,
  type OrchestratorCategory,
  type OrchestratorSettingsValues,
  type VerificationKind,
} from "../shared/orchestrator";
import { inferVerification } from "../shared/auto-rank";

const THRESHOLD_OPTIONS = [
  { label: "제한 없음 (0%)", value: "0" },
  { label: "5% 미만 시 다음 순위", value: "5" },
  { label: "10% 미만 시 다음 순위", value: "10" },
  { label: "15% 미만 시 다음 순위", value: "15" },
  { label: "20% 미만 시 다음 순위", value: "20" },
  { label: "30% 미만 시 다음 순위", value: "30" },
];

const STRATEGY_OPTIONS: Array<{ label: string; value: AutoRankStrategy }> = [
  { label: "균형 추천 (작업별 최적화 + 지갑 분산)", value: "balanced" },
  { label: "최고 성능 우선 (플래그십 중심)", value: "quality" },
  { label: "속도·한도 절약 우선 (고속 모델 중심)", value: "economy" },
];

const VERIFICATION_OPTIONS: Array<{ label: string; value: VerificationKind }> = [
  { label: "확인 안 함", value: "none" },
  { label: "테스트·타입 검사·빌드 실행", value: "code" },
  { label: "렌더링·캡처 후 이미지 확인", value: "visual" },
  { label: "출처 URL 교차 확인", value: "sources" },
  { label: "읽기 전용 (고치지 않고 근거만 보고)", value: "audit" },
];

const DELEGATION_MODE_OPTIONS: Array<{ label: string; value: DelegationMode }> = [
  { label: "능동 (메인 모델이 스스로 판단해 위임)", value: "active" },
  { label: "수동 (위임하기로 했을 때만 배정)", value: "manual" },
];

const MAX_CANDIDATES_OPTIONS = [
  { label: "2순위까지 추천", value: "2" },
  { label: "3순위까지 추천 (기본)", value: "3" },
  { label: "4순위까지 추천 (전체 지갑 활용)", value: "4" },
];

interface AutoRankPreviewState {
  strategy: AutoRankStrategy;
  generatedAt: string;
  detectedProviders: AutoRankProviderSummary[];
  eligibleModelCount: number;
  distinctPoolCount: number;
  recommendations: AutoRankCategoryResult[];
}

/**
 * Settings → Plugins → Orchestrator 설정 화면.
 * 모든 스타일은 theme.colors와 theme.fontSize 토큰을 사용해 라이트/다크/모바일을 지원합니다.
 */
export function OrchestratorSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(orchestratorSettings);
  const fetchAutoRank = useRpc(autoRankRpc);
  const resetHealth = useRpc(resetHealthRpc);
  const toast = useToast();

  const newCatLabelRef = useRef<SettingsInputHandle>(null);
  const newCatDescRef = useRef<SettingsInputHandle>(null);
  const [newCategoryLabel, setNewCategoryLabel] = useState("");
  const [newCategoryDesc, setNewCategoryDesc] = useState("");
  const [newCategoryGpu, setNewCategoryGpu] = useState(false);

  // 모델 자동 추천 상태
  const [autoRankStrategy, setAutoRankStrategy] = useState<AutoRankStrategy>("balanced");
  const [autoRankMaxCandidates, setAutoRankMaxCandidates] = useState<number>(3);
  const [autoRankBusy, setAutoRankBusy] = useState(false);
  const [autoRankPreview, setAutoRankPreview] = useState<AutoRankPreviewState | null>(null);

  // 실수 삭제·초기화 방지를 위한 2단계 인라인 확인 상태
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  // 카테고리는 한 번에 하나만 펼칩니다.
  const [openCategoryId, setOpenCategoryId] = useState<string | null>(null);

  const catalogQuery = useCatalog(host.id, settings);

  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  const styles = useMemo(
    () => ({
      root: {
        gap: layout.compact ? 12 : 16,
        paddingBottom: 24,
      },
      statusText: {
        color: theme.colors.foregroundMuted,
        fontSize: baseFont,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: smFont,
      },
      warningBanner: {
        padding: 10,
        marginHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
      },
      warningText: {
        color: theme.colors.statusWarning,
        fontSize: smFont,
      },
      categoryDetail: {
        gap: 8,
        paddingBottom: 12,
      },
      ranking: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        columnGap: 14,
        rowGap: 5,
        paddingHorizontal: 12,
        paddingBottom: 12,
      },
      detailActions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        justifyContent: "flex-end" as const,
        gap: 6,
        paddingHorizontal: 12,
      },
      candidateBox: {
        padding: 12,
        marginHorizontal: 12,
        gap: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      candidateHeader: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      rankBadge: {
        color: theme.colors.accent,
        fontSize: baseFont,
        fontWeight: "600" as const,
      },
      poolCaption: {
        color: theme.colors.foregroundMuted,
        fontSize: smFont,
      },
      actionRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      chipButton: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      chipDanger: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface2,
      },
      chipText: {
        color: theme.colors.foreground,
        fontSize: smFont,
      },
      chipDangerText: {
        color: theme.colors.statusDanger,
        fontSize: smFont,
      },
      quotaGrid: {
        gap: 8,
        padding: 12,
      },
      quotaRow: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 4,
      },
      quotaTitle: {
        color: theme.colors.foreground,
        fontSize: baseFont,
        fontWeight: "500" as const,
      },
      quotaValue: {
        color: theme.colors.foregroundMuted,
        fontSize: smFont,
      },
      autoRankPreviewBox: {
        marginHorizontal: 12,
        marginBottom: 12,
        padding: 12,
        gap: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.accent,
      },
      autoRankHeader: {
        gap: 4,
      },
      autoRankTitle: {
        color: theme.colors.accent,
        fontSize: baseFont,
        fontWeight: "600" as const,
      },
      autoRankItem: {
        paddingTop: 6,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        gap: 2,
      },
      autoRankCatLabel: {
        color: theme.colors.foreground,
        fontSize: smFont,
        fontWeight: "600" as const,
      },
      chipAccent: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      },
      chipAccentText: {
        color: theme.colors.accentForeground,
        fontSize: smFont,
        fontWeight: "600" as const,
      },
    }),
    [theme, layout.compact, baseFont, smFont],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.root}>
        <Text style={styles.statusText}>오케스트레이터 설정을 불러오는 중입니다...</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={styles.root}>
        <Text style={styles.errorText}>설정을 읽지 못했습니다: {settings.error}</Text>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="설정 오류">
        <SettingsCard>
          <SettingsRow
            label="저장된 설정 형식이 유효하지 않습니다"
            hint={settings.error}
          />
          <SettingsAction
            label="기본 프리셋으로 복구"
            actionLabel="초기화"
            disabled={settings.saving}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = settings.values;
  const revision = settings.revision;
  const catalog = catalogQuery.data;

  // 실패 시 이전 렌더의 스테일 saveError를 읽지 않고 상단 배너가 최신 에러를 보여주게 합니다.
  const saveNext = async (next: OrchestratorSettingsValues, successMessage?: string) => {
    const ok = await settings.save(next, revision);
    if (ok && successMessage) {
      toast.show(successMessage, { variant: "success" });
    } else if (!ok) {
      toast.error("설정 저장에 실패했습니다. 상단 오류 메시지를 확인하고 다시 시도하세요.");
    }
    return ok;
  };

  // 드롭다운용 통합 provider/model 옵션 목록
  const selectableModels = (catalog?.models ?? []).filter((m) => m.isSelectable !== false);
  const modelOptions = selectableModels.map((m) => ({
    label: `${m.label} (${m.provider})`,
    value: `${m.provider}/${m.model}`,
  }));

  const readyProviders = (catalog?.providers ?? []).filter(
    (p) => p.enabled && p.status === "ready",
  );
  const readyProviderIds = new Set(readyProviders.map((p) => p.provider));
  const readyModelKeys = new Set(
    selectableModels
      .filter((m) => readyProviderIds.has(m.provider))
      .map((m) => `${m.provider}/${m.model}`),
  );
  const rankings = new Map(values.categories.map((cat) => [
    cat.id, rankCandidates(cat.candidates, catalog?.autoFallbacks[cat.id]),
  ]));
  const providerCounts = new Map<string, number>();
  for (const entries of rankings.values()) {
    for (const provider of new Set(entries.map(({ candidate }) => candidate.provider))) {
      providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
    }
  }
  const unusedReadyProviders = readyProviders.filter((p) => !providerCounts.has(p.provider));
  const unavailableModels = new Set(catalog?.unavailableModels);
  const unavailableCandidateCount = values.categories.reduce(
    (sum, cat) => sum + cat.candidates.filter((c) => unavailableModels.has(`${c.provider}/${c.model}`)).length,
    0,
  );

  const formatCandidateLabel = (candidate: OrchestratorCandidate) => {
    const label =
      catalog?.models.find(
        (m) => m.provider === candidate.provider && m.model === candidate.model,
      )?.label ?? getShortModelName(candidate.model);
    return candidate.thinkingOptionId ? `${label} (${candidate.thinkingOptionId})` : label;
  };

  const runAutoRankPreview = async () => {
    setAutoRankBusy(true);
    try {
      const result = await fetchAutoRank({
        strategy: autoRankStrategy,
        maxCandidates: autoRankMaxCandidates,
      });
      if (result.eligibleModelCount === 0) {
        toast.error("현재 준비된 프로바이더에서 추천할 수 있는 모델을 찾지 못했습니다.");
        setAutoRankPreview(null);
        return;
      }
      setAutoRankPreview(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`자동 추천 계산 실패: ${message}`);
    } finally {
      setAutoRankBusy(false);
    }
  };

  const applyAutoRankPreview = async () => {
    if (!autoRankPreview) {
      return;
    }
    const byId = new Map(
      autoRankPreview.recommendations.map((rec) => [rec.categoryId, rec]),
    );
    const nextCategories = values.categories.map((cat) => {
      const rec = byId.get(cat.id);
      if (!rec || rec.candidates.length === 0) {
        return cat;
      }
      return {
        ...cat,
        candidates: rec.candidates,
        autoFallbacks: cat.autoFallbacks ?? true,
      };
    });
    const changedCount = autoRankPreview.recommendations.filter((r) => r.changed).length;
    const ok = await saveNext(
      { ...values, categories: nextCategories },
      changedCount > 0
        ? `${changedCount}개 카테고리에 자동 추천 순위를 적용했습니다.`
        : "이미 최신 추천 순위와 동일합니다.",
    );
    if (ok) {
      setAutoRankPreview(null);
    }
  };

  const autoRankSingleCategory = async (category: OrchestratorCategory) => {
    setAutoRankBusy(true);
    try {
      const result = await fetchAutoRank({
        strategy: autoRankStrategy,
        categoryId: category.id,
        maxCandidates: autoRankMaxCandidates,
      });
      const rec = result.recommendations[0];
      if (!rec || rec.candidates.length === 0) {
        toast.error("현재 사용 가능한 모델이 없어 추천 순위를 만들지 못했습니다.");
        return;
      }
      const nextCategories = values.categories.map((cat) =>
        cat.id === category.id
          ? { ...cat, candidates: rec.candidates, autoFallbacks: cat.autoFallbacks ?? true }
          : cat,
      );
      await saveNext(
        { ...values, categories: nextCategories },
        `"${category.label}" 자동 추천 적용: ${rec.reason}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(`카테고리 자동 추천 실패: ${message}`);
    } finally {
      setAutoRankBusy(false);
    }
  };

  const getModesForProvider = (providerId: string) => {
    const found = catalog?.providers.find((p) => p.provider === providerId);
    if (!found || found.modes.length === 0) {
      return [
        { label: "Bypass (bypassPermissions)", value: "bypassPermissions" },
        { label: "Full access (full-access)", value: "full-access" },
        { label: "auto", value: "auto" },
        { label: "default", value: "default" },
      ];
    }
    return found.modes.map((mode) => ({
      label: `${mode.label} (${mode.id})`,
      value: mode.id,
    }));
  };

  const getThinkingOptions = (providerId: string, modelId: string) => {
    const found = catalog?.models.find(
      (m) => m.provider === providerId && m.model === modelId,
    );
    const list = [{ label: "모델 기본값", value: "" }];
    for (const opt of found?.thinkingOptions ?? []) {
      list.push({ label: opt.label, value: opt.id });
    }
    return list;
  };

  const updateCategory = (
    categoryId: string,
    updater: (category: OrchestratorCategory) => OrchestratorCategory,
  ) => {
    const nextCategories = values.categories.map((cat) => {
      if (cat.id !== categoryId) return cat;
      const next = updater(cat);
      // 직접 뺀 모델이 곧바로 자동 예비 후보로 복귀하지 않게 합니다.
      return next.candidates !== cat.candidates ? { ...next, autoFallbacks: false } : next;
    });
    void saveNext({ ...values, categories: nextCategories });
  };

  const moveCandidate = (categoryId: string, index: number, delta: number) => {
    updateCategory(categoryId, (cat) => {
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= cat.candidates.length) {
        return cat;
      }
      const next = [...cat.candidates];
      const [item] = next.splice(index, 1);
      if (item) {
        next.splice(targetIndex, 0, item);
      }
      return { ...cat, candidates: next };
    });
  };

  const handleModelChange = (
    categoryId: string,
    index: number,
    providerModel: string,
  ) => {
    const slashIndex = providerModel.indexOf("/");
    if (slashIndex <= 0) {
      return;
    }
    const provider = providerModel.slice(0, slashIndex);
    const model = providerModel.slice(slashIndex + 1);
    const providerInfo = catalog?.providers.find((p) => p.provider === provider);
    const modelInfo = catalog?.models.find(
      (m) => m.provider === provider && m.model === model,
    );
    const defaultMode = resolveUnattendedModeId(
      provider,
      providerInfo?.modes,
      providerInfo?.defaultModeId,
    );

    const replacement: OrchestratorCandidate = {
      provider,
      model,
      modeId: defaultMode,
      thinkingOptionId: modelInfo?.defaultThinkingOptionId,
      quotaPool: inferQuotaPool(provider, model, "auto"),
    };

    updateCategory(categoryId, (cat) => {
      const next = [...cat.candidates];
      next[index] = replacement;
      return { ...cat, candidates: next };
    });
  };

  const addCandidate = (categoryId: string) => {
    const firstReadyModel =
      selectableModels.find((m) => readyProviderIds.has(m.provider)) ?? selectableModels[0];
    const providerInfo = firstReadyModel
      ? catalog?.providers.find((p) => p.provider === firstReadyModel.provider)
      : undefined;
    const newCandidate: OrchestratorCandidate = firstReadyModel
      ? {
          provider: firstReadyModel.provider,
          model: firstReadyModel.model,
          modeId: resolveUnattendedModeId(
            firstReadyModel.provider,
            providerInfo?.modes,
            providerInfo?.defaultModeId,
          ),
          thinkingOptionId: firstReadyModel.defaultThinkingOptionId,
          quotaPool: firstReadyModel.quotaPool,
        }
      : {
          provider: "claude",
          model: "claude-sonnet-5-6",
          modeId: resolveUnattendedModeId("claude"),
          thinkingOptionId: "medium",
          quotaPool: "claude",
        };
    updateCategory(categoryId, (cat) => ({
      ...cat,
      candidates: [...cat.candidates, newCandidate],
    }));
  };

  const describeWorkspace = (id: string): string => {
    const found = catalog?.enabledWorkspaces.find((workspace) => workspace.id === id);
    if (!found) {
      return catalogQuery.isFetching ? "이름을 불러오는 중" : "이름을 확인하지 못한 워크스페이스";
    }
    return found.name ?? "보관됐거나 찾을 수 없는 워크스페이스";
  };

  const handleResetHealth = async (providerModel?: string) => {
    try {
      await resetHealth({ providerModel });
      await catalogQuery.refetch();
      toast.show("실행 기록을 초기화했습니다.", { variant: "success" });
    } catch (error) {
      toast.error(`초기화 실패: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const addNewCategory = async () => {
    const trimmedLabel = (newCatLabelRef.current?.getText() ?? newCategoryLabel).trim();
    const trimmedDesc = (newCatDescRef.current?.getText() ?? newCategoryDesc).trim();
    if (!trimmedLabel) {
      toast.error("새 카테고리 이름을 입력해 주세요.");
      return;
    }
    const slug = `custom-${Date.now().toString(36)}`;
    let initialCandidates: OrchestratorCandidate[] = [];
    try {
      const auto = await fetchAutoRank({
        strategy: autoRankStrategy,
        maxCandidates: autoRankMaxCandidates,
        categoryDraft: {
          id: slug,
          label: trimmedLabel,
          description: trimmedDesc,
          aliases: [trimmedLabel],
          requiresLocalGpu: newCategoryGpu,
        },
      });
      initialCandidates = auto.recommendations[0]?.candidates ?? [];
    } catch {
      // 자동 추천 실패 시 아래 기본 후보로 안전하게 폴백합니다.
    }
    if (initialCandidates.length === 0) {
      const fallbackModel =
        selectableModels.find((m) => readyProviderIds.has(m.provider)) ?? selectableModels[0];
      const fallbackProviderInfo = fallbackModel
        ? catalog?.providers.find((p) => p.provider === fallbackModel.provider)
        : undefined;
      initialCandidates = fallbackModel
        ? [
            {
              provider: fallbackModel.provider,
              model: fallbackModel.model,
              modeId: resolveUnattendedModeId(
                fallbackModel.provider,
                fallbackProviderInfo?.modes,
                fallbackProviderInfo?.defaultModeId,
              ),
              thinkingOptionId: fallbackModel.defaultThinkingOptionId,
              quotaPool: fallbackModel.quotaPool,
            },
          ]
        : [
            {
              provider: "claude",
              model: "claude-sonnet-5-6",
              modeId: resolveUnattendedModeId("claude"),
              thinkingOptionId: "medium",
              quotaPool: "claude",
            },
          ];
    }

    const nextCategory: OrchestratorCategory = {
      id: slug,
      label: trimmedLabel,
      group: "",
      description: trimmedDesc,
      aliases: [trimmedLabel],
      requiresLocalGpu: newCategoryGpu,
      maxConcurrent: newCategoryGpu ? 1 : null,
      toolServers: [],
      verification: inferVerification({
        id: slug,
        label: trimmedLabel,
        description: trimmedDesc,
        requiresLocalGpu: newCategoryGpu,
      }),
      crossVendorReview: false,
      autoFallbacks: true,
      candidates: initialCandidates,
    };
    const ok = await saveNext(
      { ...values, categories: [...values.categories, nextCategory] },
      `"${trimmedLabel}" 카테고리를 추가하고 추천 모델 ${initialCandidates.length}개를 배정했습니다.`,
    );
    if (ok) {
      // 저장 성공 시 입력칸과 상태를 함께 깨끗이 비웁니다.
      newCatLabelRef.current?.replaceText("");
      newCatDescRef.current?.replaceText("");
      setNewCategoryLabel("");
      setNewCategoryDesc("");
      setNewCategoryGpu(false);
      setOpenCategoryId(slug);
    }
  };

  // 접힌 상태에서도 실제 배정에 쓰이는 자동 후보까지 모두 표시합니다.
  const renderCategory = (category: OrchestratorCategory) => {
    const isOpen = openCategoryId === category.id;
    const entries = rankings.get(category.id)!;
    const extra = entries.filter((entry) => entry.automatic);
    const distinctPools = new Set(
      entries.map(({ candidate: c }) =>
        quotaKey(inferQuotaPool(c.provider, c.model, c.quotaPool), c.provider)),
    );
    const singlePoolWarning = entries.length >= 2 && distinctPools.size === 1;
    const isConfirmingDelete = confirmDeleteId === category.id;
    const registeredTools = catalog?.toolServers.map((tool) => tool.name) ?? [];
    const toolNames = [...new Set([...registeredTools, ...category.toolServers])];

    return (
      <View key={category.id}>
        <SettingsAction
          label={category.requiresLocalGpu ? `${category.label} (GPU 1건)` : category.label}
          actionLabel={isOpen ? "접기" : "열기"}
          onPress={() => {
            setConfirmDeleteId(null);
            setOpenCategoryId(isOpen ? null : category.id);
          }}
        />
        <View style={styles.ranking}>
          {entries.length === 0 && <Text style={styles.poolCaption}>후보 없음</Text>}
          {entries.map(({ candidate, providerModel, rank, automatic }) => {
            const missing = unavailableModels.has(providerModel);
            return (
              <Text key={rank} style={missing ? styles.warningText : automatic ? styles.poolCaption : styles.chipText}>
                <Text style={styles.rankBadge}>{rank}순위 </Text>
                {getShortModelName(candidate.model)}{automatic ? " (자동)" : ""}{missing ? " (사용 불가)" : ""}
              </Text>
            );
          })}
        </View>
        {isOpen ? (
          <View style={styles.categoryDetail}>
            <SettingsRow
              label={`ID: ${category.id}`}
              hint={category.description || "설명 없음"}
            />
            <SettingsSwitch
              label="로컬 GPU 보호 (전체 GPU 합산 동시 1건 제한)"
              hint="켜면 방송용 AI와 RTX 4070(12GB)을 공유할 때 모든 GPU 작업 합계를 1건으로 제한합니다."
              value={category.requiresLocalGpu}
              disabled={settings.saving}
              onValueChange={(next) =>
                updateCategory(category.id, (cat) => ({
                  ...cat,
                  requiresLocalGpu: next,
                  maxConcurrent: next ? 1 : null,
                }))
              }
            />

            <SettingsSelect
              label="완료 전 결과 확인"
              hint="작업자가 확인 결과와 근거를 보고하고, 통과하지 못하면 다음 순위로 넘깁니다."
              value={category.verification}
              options={VERIFICATION_OPTIONS}
              disabled={settings.saving}
              onValueChange={(next) =>
                updateCategory(category.id, (cat) => ({ ...cat, verification: next }))
              }
            />
            <SettingsSwitch
              label="작성자와 다른 회사 모델 우선"
              hint="검수 작업에 켜면, 결과물을 만든 모델과 다른 회사의 모델을 먼저 배정합니다."
              value={category.crossVendorReview}
              disabled={settings.saving}
              onValueChange={(next) =>
                updateCategory(category.id, (cat) => ({ ...cat, crossVendorReview: next }))
              }
            />
            {toolNames.map((name) => (
              <SettingsSwitch
                key={name}
                label={`전용 도구: ${name}`}
                hint={
                  !catalog || registeredTools.includes(name)
                    ? "켜면 이 작업을 맡은 모델에 도구를 자동으로 붙입니다."
                    : "이 PC에 등록되지 않은 도구라 붙일 수 없습니다."
                }
                value={category.toolServers.includes(name)}
                disabled={settings.saving}
                onValueChange={(next) =>
                  updateCategory(category.id, (cat) => ({
                    ...cat,
                    toolServers: next
                      ? [...cat.toolServers, name]
                      : cat.toolServers.filter((tool) => tool !== name),
                  }))
                }
              />
            ))}

            {singlePoolWarning ? (
              <View style={styles.warningBanner}>
                <Text style={styles.warningText}>
                  주의: 모든 후보가 같은 한도 지갑을 공유합니다. 한도가 소진되면 함께
                  막힐 수 있으므로 다른 지갑(예: Claude 또는 Antigravity 3P) 후보를
                  추가해 두는 것이 안전합니다.
                </Text>
              </View>
            ) : null}

            {category.candidates.map((candidate, index) => {
              const currentValue = `${candidate.provider}/${candidate.model}`;
              const optionsWithCurrent = modelOptions.some((o) => o.value === currentValue)
                ? modelOptions
                : [{ label: currentValue, value: currentValue }, ...modelOptions];
              const resolvedPool = inferQuotaPool(
                candidate.provider,
                candidate.model,
                candidate.quotaPool,
              );
              const modeOptions = getModesForProvider(candidate.provider);
              const modeOptionsWithCurrent = modeOptions.some(
                (o) => o.value === candidate.modeId,
              )
                ? modeOptions
                : [{ label: candidate.modeId, value: candidate.modeId }, ...modeOptions];
              const thinkingOptions = getThinkingOptions(
                candidate.provider,
                candidate.model,
              );

              return (
                <View key={`${category.id}-${index}`} style={styles.candidateBox}>
                  <View style={styles.candidateHeader}>
                    <View>
                      <Text style={styles.rankBadge}>{index + 1}순위</Text>
                      <Text style={styles.poolCaption}>
                        {getQuotaPoolLabel(resolvedPool)}
                      </Text>
                    </View>
                    <View style={styles.actionRow}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={index === 0 || settings.saving}
                        style={styles.chipButton}
                        onPress={() => moveCandidate(category.id, index, -1)}
                      >
                        <Text style={styles.chipText}>위로</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={
                          index === category.candidates.length - 1 || settings.saving
                        }
                        style={styles.chipButton}
                        onPress={() => moveCandidate(category.id, index, 1)}
                      >
                        <Text style={styles.chipText}>아래로</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={settings.saving}
                        style={styles.chipDanger}
                        onPress={() =>
                          updateCategory(category.id, (cat) => ({
                            ...cat,
                            candidates: cat.candidates.filter((_, i) => i !== index),
                          }))
                        }
                      >
                        <Text style={styles.chipDangerText}>삭제</Text>
                      </Pressable>
                    </View>
                  </View>

                  <SettingsSelect
                    label="모델"
                    value={currentValue}
                    options={optionsWithCurrent}
                    disabled={settings.saving}
                    onValueChange={(next) =>
                      handleModelChange(category.id, index, next)
                    }
                  />
                  <SettingsSelect
                    label="권한 모드"
                    value={candidate.modeId}
                    options={modeOptionsWithCurrent}
                    disabled={settings.saving}
                    onValueChange={(next) =>
                      updateCategory(category.id, (cat) => {
                        const list = [...cat.candidates];
                        list[index] = { ...candidate, modeId: next };
                        return { ...cat, candidates: list };
                      })
                    }
                  />
                  <SettingsSelect
                    label="사고 수준"
                    value={candidate.thinkingOptionId ?? ""}
                    options={thinkingOptions}
                    disabled={settings.saving}
                    onValueChange={(next) =>
                      updateCategory(category.id, (cat) => {
                        const list = [...cat.candidates];
                        list[index] = {
                          ...candidate,
                          thinkingOptionId: next || undefined,
                        };
                        return { ...cat, candidates: list };
                      })
                    }
                  />
                </View>
              );
            })}

            <SettingsSwitch
              label="이 작업에 자동 예비 후보 사용"
              hint={!values.autoFallbacks
                ? "모델 자동 추천에서 전체 스위치를 먼저 켜세요."
                : extra.length
                  ? extra.map(({ rank, candidate }) => `${rank}순위 ${formatCandidateLabel(candidate)} (${candidate.provider})`).join(" → ")
                  : usesAutoFallbacks(category)
                    ? "현재 추가할 예비 후보가 없습니다."
                    : "저장한 순위의 모델만 사용합니다."}
              value={values.autoFallbacks && usesAutoFallbacks(category)}
              disabled={settings.saving || !values.autoFallbacks}
              onValueChange={(next) =>
                updateCategory(category.id, (cat) => ({ ...cat, autoFallbacks: next }))
              }
            />

            <SettingsAction
              label="이 카테고리만 자동 추천"
              hint={`현재 사용 가능한 모델로 이 작업의 순위를 최대 ${autoRankMaxCandidates}개까지 다시 채웁니다.`}
              actionLabel={autoRankBusy ? "계산 중..." : "자동 추천"}
              disabled={settings.saving || autoRankBusy}
              onPress={() => void autoRankSingleCategory(category)}
            />

            <SettingsAction
              label="다음 순위 후보"
              actionLabel="후보 추가"
              disabled={settings.saving}
              onPress={() => addCandidate(category.id)}
            />

            <View style={styles.detailActions}>
              {isConfirmingDelete ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    disabled={settings.saving}
                    style={styles.chipDanger}
                    onPress={() => {
                      setConfirmDeleteId(null);
                      void saveNext(
                        {
                          ...values,
                          categories: values.categories.filter((c) => c.id !== category.id),
                        },
                        `"${category.label}" 카테고리를 삭제했습니다.`,
                      );
                    }}
                  >
                    <Text style={styles.chipDangerText}>삭제 확인</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={settings.saving}
                    style={styles.chipButton}
                    onPress={() => setConfirmDeleteId(null)}
                  >
                    <Text style={styles.chipText}>취소</Text>
                  </Pressable>
                </>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  style={styles.chipDanger}
                  onPress={() => setConfirmDeleteId(category.id)}
                >
                  <Text style={styles.chipDangerText}>카테고리 삭제</Text>
                </Pressable>
              )}
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.root}>
      {settings.saveError ? (
        <Text style={styles.errorText}>저장 오류: {settings.saveError}</Text>
      ) : null}

      <SettingsSection
        title="작업별 모델 순위"
        trailing={
          <Pressable
            accessibilityRole="button"
            style={styles.chipButton}
            disabled={settings.saving || catalogQuery.isFetching}
            onPress={() => void catalogQuery.refetch()}
          >
            <Text style={styles.chipText}>{catalogQuery.isFetching ? "읽는 중…" : "새로 읽기"}</Text>
          </Pressable>
        }
      >
        <SettingsCard>
          <View style={styles.quotaGrid}>
            <Text style={styles.quotaTitle}>{host.label} · 작업 {values.categories.length}개</Text>
            <Text style={styles.statusText}>
              {[...providerCounts].map(([provider, count]) => {
                const name = catalog?.providers.find((p) => p.provider === provider)?.label ?? provider;
                return `${provider === "codex" ? "GPT (Codex)" : name} ${count}개`;
              }).join("  ·  ") || "등록된 후보가 없습니다."}
            </Text>
            <Text style={styles.poolCaption}>
              {catalogQuery.isLoading ? "자동 후보를 확인하고 있습니다…" : "자동 후보를 포함한 작업 수입니다. 같은 공급자는 작업마다 한 번만 셉니다."}
            </Text>
            {catalogQuery.isError && <Text style={styles.errorText}>최신 모델 목록을 읽지 못했습니다.</Text>}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="기본 동작 설정">
        <SettingsCard>
          <SettingsSwitch
            label="오케스트레이터 사용"
            hint="끄면 모든 워크스페이스에서 배정 도구 주입과 실행을 중단합니다."
            value={values.enabled}
            disabled={settings.saving}
            onValueChange={(next) => void saveNext({ ...values, enabled: next })}
          />
          <SettingsSwitch
            label="모든 워크스페이스에 적용"
            hint="꺼 두면 채팅창 위 '오케스트라' 버튼으로 켠 워크스페이스에서만 동작합니다(다른 프로젝트 보호)."
            value={values.applyToAllWorkspaces}
            disabled={settings.saving}
            onValueChange={(next) =>
              void saveNext({ ...values, applyToAllWorkspaces: next })
            }
          />
          <SettingsSelect
            label="메인 모델 위임 방식"
            hint="새 대화를 시작하거나 대화를 다시 열 때 적용됩니다."
            value={values.delegationMode}
            options={DELEGATION_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => void saveNext({ ...values, delegationMode: next })}
          />
          <SettingsSwitch
            label="막힌 모델 자동 우회"
            hint="실행이 거부되거나 3번 연속 실패한 모델은 30분, 한도 오류가 나면 같은 한도를 쓰는 모델을 모두 10분 쉬게 하고 다음 순위를 씁니다."
            value={values.autoCircuitBreaker}
            disabled={settings.saving}
            onValueChange={(next) => void saveNext({ ...values, autoCircuitBreaker: next })}
          />
          <SettingsSelect
            label="세션(5시간) 최소 잔여 한도"
            hint="이 비율 미만이면 다음 순위 모델로 자동 넘어갑니다."
            value={String(values.minSessionRemainingPct)}
            options={THRESHOLD_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) =>
              void saveNext({ ...values, minSessionRemainingPct: Number(next) })
            }
          />
          <SettingsSelect
            label="주간 최소 잔여 한도"
            hint="이 비율 미만이면 다음 순위 모델로 자동 넘어갑니다."
            value={String(values.minWeeklyRemainingPct)}
            options={THRESHOLD_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) =>
              void saveNext({ ...values, minWeeklyRemainingPct: Number(next) })
            }
          />
        </SettingsCard>
      </SettingsSection>

      {!values.applyToAllWorkspaces && values.enabledWorkspaceIds.length > 0 ? (
        <SettingsSection title={`켜진 워크스페이스 (${values.enabledWorkspaceIds.length})`}>
          <SettingsCard>
            {values.enabledWorkspaceIds.map((id) => (
              <SettingsAction
                key={id}
                label={describeWorkspace(id)}
                hint={id}
                actionLabel="끄기"
                disabled={settings.saving}
                onPress={() =>
                  void saveNext({
                    ...values,
                    enabledWorkspaceIds: values.enabledWorkspaceIds.filter((other) => other !== id),
                  })
                }
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title="한도 지갑(Quota Pool) 캐시 현황"
        trailing={
          <Pressable
            accessibilityRole="button"
            style={styles.chipButton}
            onPress={() => void catalogQuery.refetch()}
          >
            <Text style={styles.chipText}>새로 읽기</Text>
          </Pressable>
        }
      >
        <SettingsCard>
          <View style={styles.quotaGrid}>
            {catalogQuery.isLoading ? (
              <Text style={styles.statusText}>프로바이더 및 한도 캐시를 읽는 중...</Text>
            ) : catalog?.quotaPools.length ? (
              catalog.quotaPools.map((pool) => (
                <View key={quotaKey(pool.pool, pool.provider)} style={styles.quotaRow}>
                  <View>
                    <Text style={styles.quotaTitle}>{pool.label}</Text>
                    {pool.note ? (
                      <Text style={styles.poolCaption}>{pool.note}</Text>
                    ) : null}
                  </View>
                  <Text style={styles.quotaValue}>{formatQuotaSummary(pool)}</Text>
                </View>
              ))
            ) : (
              <Text style={styles.statusText}>
                표시할 한도 정보가 없습니다(수동 새로고침 전이거나 사용량 조회 비활성 상태).
              </Text>
            )}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="모델 자동 추천 (현재 프로바이더 기준)">
        <SettingsCard>
          <SettingsSwitch
            label="새 모델을 자동 예비 후보로 사용"
            hint="저장 순위 뒤에 한도 지갑별로 예비 모델을 하나씩 추가합니다. PCB·CAD 등 미등록 작업도 배정할 때 자동으로 순위를 정합니다. 직접 편집한 순위는 각 작업에서 켤 수 있습니다."
            value={values.autoFallbacks}
            disabled={settings.saving}
            onValueChange={(next) => void saveNext({ ...values, autoFallbacks: next })}
          />
          <SettingsRow
            label="감지된 활성 프로바이더"
            hint={
              catalogQuery.isLoading
                ? "프로바이더와 모델 목록을 읽는 중..."
                : readyProviders.length > 0
                  ? `${readyProviders.map((p) => p.label).join(" · ")} (모델 ${readyModelKeys.size}개)`
                  : "준비 완료(ready) 상태의 프로바이더가 없습니다."
            }
          />
          {unavailableCandidateCount > 0 || unusedReadyProviders.length > 0 ? (
            <View style={styles.warningBanner}>
              <Text style={styles.warningText}>
                {unavailableCandidateCount > 0
                  ? `저장 순위 ${unavailableCandidateCount}곳에 현재 사용할 수 없는 모델 ${unavailableModels.size}개가 있습니다. `
                  : ""}
                {unusedReadyProviders.length > 0
                  ? `아직 순위표에 반영되지 않은 프로바이더(${unusedReadyProviders.map((p) => p.label).join(", ")})가 감지되었습니다. `
                  : ""}
                아래에서 '추천 계산'을 눌러 현재 환경에 맞는 순위로 자동 정리할 수 있습니다.
              </Text>
            </View>
          ) : null}
          <SettingsSelect
            label="추천 성향"
            hint="작업 특성과 한도 지갑 분산을 기준으로 모델을 자동 배치합니다."
            value={autoRankStrategy}
            options={STRATEGY_OPTIONS}
            disabled={settings.saving || autoRankBusy}
            onValueChange={(next) => {
              setAutoRankStrategy(next);
              setAutoRankPreview(null);
            }}
          />
          <SettingsSelect
            label="카테고리별 후보 개수"
            hint="서로 다른 한도 지갑을 우선 배치해 폴백 안정성을 높입니다."
            value={String(autoRankMaxCandidates)}
            options={MAX_CANDIDATES_OPTIONS}
            disabled={settings.saving || autoRankBusy}
            onValueChange={(next) => {
              setAutoRankMaxCandidates(Number(next));
              setAutoRankPreview(null);
            }}
          />
          <SettingsAction
            label="현재 설치된 모델로 전체 순위 자동 추천"
            hint="레거시·비활성 모델을 제외하고, 현재 사용 가능한 모델만으로 1~4순위와 권한 모드·사고 수준을 계산합니다."
            actionLabel={autoRankBusy ? "계산 중..." : "추천 계산"}
            disabled={settings.saving || autoRankBusy || readyProviders.length === 0}
            onPress={() => void runAutoRankPreview()}
          />

          {autoRankPreview ? (
            <View style={styles.autoRankPreviewBox}>
              <View style={styles.autoRankHeader}>
                <Text style={styles.autoRankTitle}>
                  자동 추천 미리보기 ({autoRankPreview.recommendations.filter((r) => r.changed).length}/
                  {autoRankPreview.recommendations.length}개 카테고리 변경)
                </Text>
                <Text style={styles.poolCaption}>
                  감지:{" "}
                  {autoRankPreview.detectedProviders
                    .filter((p) => p.ready && p.eligibleModelCount > 0)
                    .map((p) => `${p.label}(${p.eligibleModelCount})`)
                    .join(" · ")}{" "}
                  · {autoRankPreview.distinctPoolCount}개 한도 지갑 분산
                </Text>
              </View>

              {autoRankPreview.recommendations.map((rec) => (
                <View key={rec.categoryId} style={styles.autoRankItem}>
                  <Text style={styles.autoRankCatLabel}>
                    {rec.categoryLabel}
                    {rec.changed ? " · 변경" : " · 동일"}
                  </Text>
                  <Text style={styles.poolCaption}>
                    {rec.candidates
                      .map((c, idx) => `${idx + 1}. ${formatCandidateLabel(c)}`)
                      .join(" → ") || "추천 후보 없음"}
                  </Text>
                </View>
              ))}

              <View style={styles.actionRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  style={styles.chipAccent}
                  onPress={() => void applyAutoRankPreview()}
                >
                  <Text style={styles.chipAccentText}>추천 순위 전체 적용</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  style={styles.chipButton}
                  onPress={() => setAutoRankPreview(null)}
                >
                  <Text style={styles.chipText}>취소</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {catalog?.workerHealth.length ? (
        <SettingsSection
          title="모델별 실행 결과"
          trailing={
            <Pressable
              accessibilityRole="button"
              style={styles.chipButton}
              onPress={() => void handleResetHealth()}
            >
              <Text style={styles.chipText}>전체 초기화</Text>
            </Pressable>
          }
        >
          <SettingsCard>
            <View style={styles.quotaGrid}>
              {catalog.workerHealth.map((health) => (
                <View key={health.providerModel} style={styles.quotaRow}>
                  <View style={{ flexShrink: 1 }}>
                    <Text style={styles.quotaTitle}>{health.providerModel}</Text>
                    <Text style={styles.poolCaption}>
                      성공 {health.successCount} · 실패 {health.failureCount}
                      {health.unverifiedCount > 0 ? ` · 검증 미통과 ${health.unverifiedCount}` : ""}
                      {health.avgDurationMs !== null
                        ? ` · 평균 ${(health.avgDurationMs / 1000).toFixed(1)}초`
                        : ""}
                      {health.cooldownUntil ? " · 쉬는 중" : ""}
                    </Text>
                    {health.lastError ? (
                      <Text style={styles.errorText}>최근 오류: {health.lastError}</Text>
                    ) : null}
                  </View>
                  {health.cooldownUntil ? (
                    <Pressable
                      accessibilityRole="button"
                      style={styles.chipButton}
                      onPress={() => void handleResetHealth(health.providerModel)}
                    >
                      <Text style={styles.chipText}>다시 사용</Text>
                    </Pressable>
                  ) : null}
                </View>
              ))}
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {groupCategories(values.categories).map((group) => (
        <SettingsSection key={group.name} title={`${group.name} (${group.categories.length})`}>
          <SettingsCard>{group.categories.map(renderCategory)}</SettingsCard>
        </SettingsSection>
      ))}

      <SettingsSection title="새 작업 카테고리 추가">
        <SettingsCard>
          <SettingsInput
            ref={newCatLabelRef}
            label="카테고리 이름"
            placeholder="예: 기획 / 문서 작성"
            onChangeText={setNewCategoryLabel}
          />
          <SettingsInput
            ref={newCatDescRef}
            label="설명"
            placeholder="어떤 작업에 쓸지 간단히 적어 주세요"
            onChangeText={setNewCategoryDesc}
          />
          <SettingsSwitch
            label="로컬 GPU 보호 (동시 1건)"
            value={newCategoryGpu}
            onValueChange={setNewCategoryGpu}
          />
          <SettingsAction
            label="목록에 추가"
            actionLabel="추가"
            disabled={settings.saving}
            onPress={() => void addNewCategory()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="프리셋 초기화">
        <SettingsCard>
          {confirmReset ? (
            <SettingsRow
              label="정말 기본 프리셋으로 덮어쓰시겠습니까?"
              hint={`직접 편집한 카테고리·순위표가 기본 ${DEFAULT_CATEGORIES.length}개 프리셋으로 바뀝니다.`}
            >
              <View style={styles.actionRow}>
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  style={styles.chipDanger}
                  onPress={() => {
                    setConfirmReset(false);
                    void saveNext(
                      { ...values, categories: DEFAULT_CATEGORIES },
                      "기본 순위표 프리셋으로 복원했습니다.",
                    );
                  }}
                >
                  <Text style={styles.chipDangerText}>복원 확인</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={settings.saving}
                  style={styles.chipButton}
                  onPress={() => setConfirmReset(false)}
                >
                  <Text style={styles.chipText}>취소</Text>
                </Pressable>
              </View>
            </SettingsRow>
          ) : (
            <SettingsAction
              label="기본 카테고리·순위표로 되돌리기"
              hint="Git 올리기부터 3D 모델링까지 처음 넣어 둔 카테고리와 순위로 복원합니다."
              actionLabel="기본값 복원"
              disabled={settings.saving}
              onPress={() => setConfirmReset(true)}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
