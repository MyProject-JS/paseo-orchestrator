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
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  catalogRpc,
  DEFAULT_CATEGORIES,
  getQuotaPoolLabel,
  getUnattendedModeId,
  groupCategories,
  inferQuotaPool,
  orchestratorSettings,
  type OrchestratorCandidate,
  type OrchestratorCategory,
  type OrchestratorSettingsValues,
} from "../shared/orchestrator";

const THRESHOLD_OPTIONS = [
  { label: "제한 없음 (0%)", value: "0" },
  { label: "5% 미만 시 다음 순위", value: "5" },
  { label: "10% 미만 시 다음 순위", value: "10" },
  { label: "15% 미만 시 다음 순위", value: "15" },
  { label: "20% 미만 시 다음 순위", value: "20" },
  { label: "30% 미만 시 다음 순위", value: "30" },
];

/**
 * Settings → Plugins → Orchestrator 설정 화면.
 * 모든 스타일은 theme.colors와 theme.fontSize 토큰을 사용해 라이트/다크/모바일을 지원합니다.
 */
export function OrchestratorSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(orchestratorSettings);
  const fetchCatalog = useRpc(catalogRpc);
  const toast = useToast();

  const newCatLabelRef = useRef<SettingsInputHandle>(null);
  const newCatDescRef = useRef<SettingsInputHandle>(null);
  const [newCategoryLabel, setNewCategoryLabel] = useState("");
  const [newCategoryDesc, setNewCategoryDesc] = useState("");
  const [newCategoryGpu, setNewCategoryGpu] = useState(false);

  // 실수 삭제·초기화 방지를 위한 2단계 인라인 확인 상태
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  // 카테고리는 한 번에 하나만 펼칩니다.
  const [openCategoryId, setOpenCategoryId] = useState<string | null>(null);

  const catalogQuery = useQuery({
    queryKey: ["paseo-orchestrator", "catalog"],
    queryFn: () => fetchCatalog({}),
    staleTime: 15_000,
  });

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
  const modelOptions = (catalog?.models ?? []).map((m) => ({
    label: `${m.label} (${m.provider})`,
    value: `${m.provider}/${m.model}`,
  }));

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
    const nextCategories = values.categories.map((cat) =>
      cat.id === categoryId ? updater(cat) : cat,
    );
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
    const defaultMode =
      provider === "claude" || provider === "antigravity"
        ? getUnattendedModeId(provider)
        : (providerInfo?.defaultModeId ?? providerInfo?.modes[0]?.id ?? "default");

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
    const firstModel = catalog?.models[0];
    const newCandidate: OrchestratorCandidate = firstModel
      ? {
          provider: firstModel.provider,
          model: firstModel.model,
          modeId: getUnattendedModeId(firstModel.provider),
          thinkingOptionId: firstModel.defaultThinkingOptionId,
          quotaPool: firstModel.quotaPool,
        }
      : {
          provider: "claude",
          model: "claude-sonnet-5-6",
          modeId: getUnattendedModeId("claude"),
          thinkingOptionId: "medium",
          quotaPool: "claude",
        };
    updateCategory(categoryId, (cat) => ({
      ...cat,
      candidates: [...cat.candidates, newCandidate],
    }));
  };

  const addNewCategory = async () => {
    const trimmedLabel = (newCatLabelRef.current?.getText() ?? newCategoryLabel).trim();
    const trimmedDesc = (newCatDescRef.current?.getText() ?? newCategoryDesc).trim();
    if (!trimmedLabel) {
      toast.error("새 카테고리 이름을 입력해 주세요.");
      return;
    }
    const slug = `custom-${Date.now().toString(36)}`;
    const nextCategory: OrchestratorCategory = {
      id: slug,
      label: trimmedLabel,
      group: "",
      description: trimmedDesc,
      aliases: [trimmedLabel],
      requiresLocalGpu: newCategoryGpu,
      maxConcurrent: newCategoryGpu ? 1 : null,
      candidates: [
        {
          provider: "claude",
          model: "claude-sonnet-5-6",
          modeId: getUnattendedModeId("claude"),
          thinkingOptionId: "medium",
          quotaPool: "claude",
        },
      ],
    };
    const ok = await saveNext(
      { ...values, categories: [...values.categories, nextCategory] },
      `"${trimmedLabel}" 카테고리를 추가했습니다.`,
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

  const describeChain = (category: OrchestratorCategory) =>
    category.candidates
      .map((c, index) => {
        const label =
          catalog?.models.find((m) => m.provider === c.provider && m.model === c.model)?.label ??
          c.model;
        return `${index + 1}순위 ${label}`;
      })
      .join(" → ") || "후보 없음";

  // 접힌 상태에서는 이름과 순위 요약만, 펼치면 기존 편집 영역을 보여줍니다.
  const renderCategory = (category: OrchestratorCategory) => {
    const isOpen = openCategoryId === category.id;
    const distinctPools = new Set(
      category.candidates.map((c) => inferQuotaPool(c.provider, c.model, c.quotaPool)),
    );
    const singlePoolWarning = category.candidates.length >= 2 && distinctPools.size === 1;
    const isConfirmingDelete = confirmDeleteId === category.id;

    return (
      <View key={category.id}>
        <SettingsAction
          label={category.requiresLocalGpu ? `${category.label} (GPU 1건)` : category.label}
          hint={describeChain(category)}
          actionLabel={isOpen ? "접기" : "열기"}
          onPress={() => {
            setConfirmDeleteId(null);
            setOpenCategoryId(isOpen ? null : category.id);
          }}
        />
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
                <View key={pool.pool} style={styles.quotaRow}>
                  <View>
                    <Text style={styles.quotaTitle}>{pool.label}</Text>
                    {pool.note ? (
                      <Text style={styles.poolCaption}>{pool.note}</Text>
                    ) : null}
                  </View>
                  <Text style={styles.quotaValue}>
                    세션{" "}
                    {pool.sessionRemainingPct !== null
                      ? `${pool.sessionRemainingPct.toFixed(0)}%`
                      : "-"}{" "}
                    · 주간{" "}
                    {pool.weeklyRemainingPct !== null
                      ? `${pool.weeklyRemainingPct.toFixed(0)}%`
                      : "-"}
                  </Text>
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
