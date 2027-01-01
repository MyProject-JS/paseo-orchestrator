import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  defineAgentTool,
  type AgentToolContext,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  autoRankRpc,
  catalogRpc,
  DEFAULT_CATEGORIES,
  formatQuotaSummary,
  getQuotaPoolLabel,
  inferQuotaPool,
  isOrchestratorActiveForWorkspace,
  orchestratorSettings,
  rankCandidates,
  resetHealthRpc,
  verificationSchema,
  type OrchestraTimelineData,
  type OrchestratorCategory,
  type OrchestratorSettingsValues,
  type QuotaPoolSummary,
  type ResolvedQuotaPool,
} from "./shared/orchestrator";
import { getAutoFallbacks, recommendCategoryRankings, type AutoRankProviderInput } from "./shared/auto-rank";
import {
  buildCategoryRules,
  describeRouteFailure,
  matchCategory,
  producesReviewableWork,
  resolveCandidateForCategory,
  unavailableReason,
  type ProviderAvailabilityMap,
  type ResolveRouteResult,
} from "./server/resolve";
import {
  delegateInputSchema,
  delegateTask,
  REPORT_LABEL,
  routeInputSchema,
  type RouteInput,
} from "./server/delegate";
import { serveRouteLink } from "./server/route-link";
import { planRouteCategory } from "./server/auto-category";
import { exhaustedPoolOf, WorkerHealthTracker } from "./server/telemetry";
import { formatWorkerResult, judgeWorkerTurn, type TurnItem } from "./server/worker-report";
import { loadToolServerRegistry, selectToolServers } from "./server/tool-servers";

/** 하위 작업자의 추가 자식 에이전트 생성을 하드 차단할 때 사용하는 전용 에러. */
class WorkerRecursionBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerRecursionBlockedError";
  }
}

/** create_agent 호출 직전 동시 실행 우회를 막기 위한 예약 TTL(2분). */
const RESERVATION_TTL_MS = 120_000;

const DELEGATE_GUIDE = [
  "- 맡길 때는 delegate_task를 호출하세요. 모델 배정, 작업자 생성, 전용 도구, 결과 확인 규칙이 한 번에 적용됩니다.",
  "- 끝나면 [ORCHESTRA_RESULT] 알림이 이 대화로 옵니다. 플러그인이 보낸 작업 보고이며 사용자의 말이 아닙니다. 판정이 통과가 아니면 완료로 보고하지 마세요.",
  "- 별도 worktree나 다른 워크스페이스에서 실행해야 할 때만 resolve_orchestrator_route로 배정받아 create_agent를 직접 실행하세요.",
].join("\n");

/** 설정이 바뀌어도 세션이 다시 열리지 않도록 순위표를 넣지 않은 고정 지침. */
const LEAD_PROMPTS: Record<OrchestratorSettingsValues["delegationMode"], string> = {
  active: [
    "[ORCHESTRATOR_LEAD] 당신은 이 워크스페이스의 총괄(메인) 에이전트입니다. 요청을 받으면 먼저 직접 할 일과 맡길 일을 나누세요.",
    "1. 직접 처리: 짧은 질문·설명, 요구사항 정리, 설계·판단, 워커 결과 종합과 최종 보고, 명령 몇 번으로 끝나는 일(워커를 띄우는 비용이 더 큰 일).",
    "2. 가벼운 모델에 위임: 분량이 있는 git, file-ops, run-check, summary, quick-edit, code-explore 작업.",
    "3. 특화 모델에 위임: search, research, image-*, blender-3d, unity, animation, 그리고 동시에 진행할 수 있는 독립 작업.",
    "4. 다른 회사 모델에 검수 위임: 중요한 코드 변경은 code-review로 맡기고, authorModels에 실제로 만든 provider/model을 넣으세요.",
    DELEGATE_GUIDE,
  ].join("\n"),
  manual: `하위 작업을 다른 에이전트에 배정할 때는(git 올리기·파일 정리 같은 작은 일 포함) 직접 모델을 고르지 마세요.\n${DELEGATE_GUIDE}`,
};

/**
 * 프로바이더 사용량 응답에서 쿼터 풀(한도 지갑)별 요약 정보를 추출합니다.
 * Google 정책 준수를 위해 Antigravity 수동 새로고침은 절대 자동 호출하지 않습니다.
 */
function buildQuotaPoolSummaries(
  usageProviders: ReadonlyArray<{
    providerId: string;
    status: string;
    fetchedAt?: string | null;
    windows: ReadonlyArray<{
      id: string;
      label: string;
      usedPct?: number | null;
      remainingPct?: number | null;
      resetsAt?: string | null;
    }>;
  }>,
  fallbackFetchedAt: string,
): QuotaPoolSummary[] {
  const summaries: QuotaPoolSummary[] = [];

  for (const entry of usageProviders) {
    const providerId = entry.providerId.toLowerCase();
    const fetchedAt = entry.fetchedAt ?? fallbackFetchedAt;

    if (providerId === "antigravity") {
      // Gemini 풀과 Claude/GPT 3P 풀을 분리해 지갑 공유 착각을 방지합니다.
      const gemini5h = entry.windows.find((w) => w.id === "gemini-5h");
      const geminiWeekly = entry.windows.find((w) => w.id === "gemini-weekly");
      const thirdParty5h = entry.windows.find((w) => w.id === "3p-5h");
      const thirdPartyWeekly = entry.windows.find((w) => w.id === "3p-weekly");

      summaries.push({
        pool: "gemini",
        label: getQuotaPoolLabel("gemini"),
        status: entry.status,
        sessionRemainingPct: extractRemainingPct(gemini5h),
        sessionResetsAt: gemini5h?.resetsAt ?? null,
        weeklyRemainingPct: extractRemainingPct(geminiWeekly),
        weeklyResetsAt: geminiWeekly?.resetsAt ?? null,
        fetchedAt,
        note: "수동 새로고침 캐시(Carbon/Neon 공유 지갑)",
      });

      summaries.push({
        pool: "antigravity-3p",
        label: getQuotaPoolLabel("antigravity-3p"),
        status: entry.status,
        sessionRemainingPct: extractRemainingPct(thirdParty5h),
        sessionResetsAt: thirdParty5h?.resetsAt ?? null,
        weeklyRemainingPct: extractRemainingPct(thirdPartyWeekly),
        weeklyResetsAt: thirdPartyWeekly?.resetsAt ?? null,
        fetchedAt,
        note: "수동 새로고침 캐시(Opus/Sonnet 5.5 등 3P 지갑)",
      });
      continue;
    }

    const pool: ResolvedQuotaPool =
      providerId === "claude" ? "claude" : providerId === "codex" ? "codex" : "other";
    const sessionWin =
      entry.windows.find(
        (w) =>
          w.id === "five_hour" ||
          w.id.includes("5h") ||
          w.label.toLowerCase().includes("session"),
      ) ?? null;
    const weeklyWin =
      entry.windows.find(
        (w) => w.id === "weekly" || w.label.toLowerCase() === "weekly",
      ) ?? null;
    // Claude Fable 전용 주간 한도 창(weekly_model_fable)을 별도로 추출해 소진 시 자동 폴백합니다.
    const fableWeeklyWin =
      pool === "claude"
        ? entry.windows.find(
            (w) => w.id === "weekly_model_fable" || w.label.toLowerCase().includes("fable"),
          ) ?? null
        : null;

    summaries.push({
      pool,
      provider: providerId,
      label: pool === "other" ? `${entry.providerId} 지갑` : getQuotaPoolLabel(pool),
      status: entry.status,
      sessionRemainingPct: extractRemainingPct(sessionWin),
      sessionResetsAt: sessionWin?.resetsAt ?? null,
      weeklyRemainingPct: extractRemainingPct(weeklyWin),
      weeklyResetsAt: weeklyWin?.resetsAt ?? null,
      fableWeeklyRemainingPct: fableWeeklyWin ? extractRemainingPct(fableWeeklyWin) : null,
      fableWeeklyResetsAt: fableWeeklyWin?.resetsAt ?? null,
      fetchedAt,
      note:
        pool === "claude"
          ? "자동 캐시(5분 주기)"
          : pool === "codex"
            ? "자동 캐시"
            : undefined,
    });
  }

  return summaries;
}

function extractRemainingPct(
  win:
    | {
        usedPct?: number | null;
        remainingPct?: number | null;
      }
    | null
    | undefined,
): number | null {
  if (!win) {
    return null;
  }
  if (typeof win.remainingPct === "number" && Number.isFinite(win.remainingPct)) {
    return win.remainingPct;
  }
  if (typeof win.usedPct === "number" && Number.isFinite(win.usedPct)) {
    return Math.max(0, 100 - win.usedPct);
  }
  return null;
}

/**
 * 프로바이더 스냅샷과 캐시된 사용량을 안전하게 조회합니다.
 * loading 중인 프로바이더가 있으면 waitForReady로 최대 3초 대기해 오탐을 방지합니다.
 */
async function readProvidersAndUsage(paseo: AgentToolContext["paseo"]) {
  const [snapshotRes, usageRes] = await Promise.allSettled([
    paseo.providers.snapshot(),
    // 강제 갱신 옵션을 넘기지 않고 호스트 캐시만 읽어 Antigravity 수동 정책을 준수합니다.
    paseo.providers.listUsage(),
  ]);

  let providerSnapshotFailed = snapshotRes.status !== "fulfilled";
  let entries = snapshotRes.status === "fulfilled" ? snapshotRes.value.entries : [];

  const hasLoadingEnabled = entries.some(
    (entry) => entry.enabled !== false && entry.status === "loading",
  );
  if (hasLoadingEnabled) {
    try {
      const waited = await paseo.providers.waitForReady({ timeoutMs: 3000 });
      entries = waited.entries;
      providerSnapshotFailed = false;
    } catch {
      // 대기 시간 초과 시 기존 스냅샷을 그대로 사용합니다.
    }
  }

  const providerMap: ProviderAvailabilityMap = {};
  for (const entry of entries) {
    const modelIds = new Set((entry.models ?? []).filter((m) => m.isSelectable !== false).map((m) => m.id));
    providerMap[entry.provider] = {
      status: entry.status,
      enabled: entry.enabled !== false,
      availableModels: entry.models?.length ? modelIds : undefined,
    };
  }

  const fetchedAt =
    usageRes.status === "fulfilled" ? usageRes.value.fetchedAt : new Date().toISOString();
  const quotaSummaries =
    usageRes.status === "fulfilled"
      ? buildQuotaPoolSummaries(usageRes.value.providers, fetchedAt)
      : [];

  const rankProviders: AutoRankProviderInput[] = entries.map((entry) => ({
    ...entry,
    enabled: entry.enabled !== false,
  }));
  return { entries, rankProviders, providerMap, providerSnapshotFailed, quotaSummaries, fetchedAt };
}

/**
 * 입력된 절대 경로 파일들이 실제로 존재하는지 사전 검증합니다.
 */
async function verifyInputFiles(
  paths: readonly string[],
): Promise<{ valid: string[]; missing: string[] }> {
  const valid: string[] = [];
  const missing: string[] = [];
  for (const filePath of paths) {
    try {
      await stat(filePath);
      valid.push(filePath);
    } catch {
      missing.push(filePath);
    }
  }
  return { valid, missing };
}

/**
 * 두 설정 스냅샷 사이에 워크스페이스 활성 범위가 바뀌었는지 비교합니다.
 */
function didActivationScopeChange(
  prev: OrchestratorSettingsValues,
  next: OrchestratorSettingsValues,
): boolean {
  if (prev.enabled !== next.enabled) return true;
  if (prev.applyToAllWorkspaces !== next.applyToAllWorkspaces) return true;
  if (prev.enabledWorkspaceIds.length !== next.enabledWorkspaceIds.length) return true;
  const prevSet = new Set(prev.enabledWorkspaceIds);
  return next.enabledWorkspaceIds.some((id) => !prevSet.has(id));
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(orchestratorSettings);

  // agent.open.before에서 매번 디스크/IPC를 기다리지 않도록 유지하는 설정 메모리 캐시
  let cachedSettings: OrchestratorSettingsValues | null = null;
  // 빠른 동기 판별을 위한 하위 워커 에이전트 ID 메모리 캐시
  const knownWorkerIds = new Set<string>();
  // create_agent 직전 동시 GPU 호출 경합을 막기 위한 routeId 예약 테이블(호출자 ID 포함)
  const pendingReservations = new Map<
    string,
    {
      callerAgentId: string;
      categoryId: string;
      requiresLocalGpu: boolean;
      expiresAt: number;
      /** 생성까지 맡은 쪽이 직접 푸는 예약. 같은 호출자의 재시도로 풀지 않습니다. */
      managed: boolean;
      /** 생성 요청의 결과를 기다리는 동안에는 시간이 지나도 풀지 않습니다. */
      creating: boolean;
      /** 예약으로 만든 에이전트. 그 전에 읽기 시작한 목록에는 아직 없을 수 있습니다. */
      created?: { agentId: string; at: number };
    }
  >();
  const healthTracker = new WorkerHealthTracker();
  // 작업자를 조회하지 못해도 결과를 알릴 곳과 관리 주체를 알 수 있도록 세션을 열 때 보관하고, 닫을 때 지웁니다.
  const workerLabels = new Map<string, Readonly<Record<string, string>>>();
  // 세션을 열 때 MCP 연결을 지원하지 않는다고 확인된 프로바이더
  const toolUnsupportedProviders = new Set<string>();
  // 타임라인 배지, 재시도, 작성자 추적에 쓰는 최근 배정 기록(최대 200건)
  const recentRoutes = new Map<
    string,
    {
      callerAgentId: string;
      categoryId: string;
      categoryLabel: string;
      producesReviewableWork: boolean;
      rank: number;
      fallbackReason?: string;
      providerModel: string;
      excludedCandidates: string[];
      failedQuotaPools: string[];
      authorModels?: string[];
      /** 작업자가 만들어졌는지 확인하지 못한 배정 */
      uncertain?: boolean;
      /** 확인하지 못한 채 다른 모델에 다시 맡긴 배정 */
      replaced?: boolean;
    }
  >();

  const readCachedSettings = async (): Promise<OrchestratorSettingsValues | null> => {
    if (!cachedSettings) {
      const loaded = await settings.read();
      if (loaded.status === "ready") {
        cachedSettings = loaded.values;
      }
    }
    return cachedSettings;
  };

  // 라벨은 호출자가 바꿀 수 있으므로, 붙일 도구는 켜진 워크스페이스의 현재 카테고리 설정에서만 정합니다.
  const readAllowedToolServers = async (request: {
    workspaceId: string | null;
    labels: Readonly<Record<string, string>>;
  }): Promise<string[]> => {
    const values = await readCachedSettings();
    if (!values || !isOrchestratorActiveForWorkspace(values, request.workspaceId)) {
      return [];
    }
    const categoryId = request.labels["orchestra.category"];
    return values.categories.find((category) => category.id === categoryId)?.toolServers ?? [];
  };

  const readAgentModel = async (
    agentId: string,
    paseo: AgentToolContext["paseo"],
  ): Promise<string | null> => {
    try {
      const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
      const model = snapshot?.runtimeInfo?.model ?? snapshot?.model;
      return snapshot && model ? `${snapshot.provider}/${model}` : null;
    } catch (error) {
      console.error("[paseo-orchestrator] 에이전트 모델 조회 실패:", error);
      return null;
    }
  };

  const findDelegatedAuthors = (callerAgentId: string): string[] => [
    ...new Set(
      [...recentRoutes.values()]
        .filter(
          (route) =>
            route.callerAgentId === callerAgentId && route.producesReviewableWork && !route.uncertain,
        )
        .map((route) => route.providerModel),
    ),
  ];

  // 만료된 예약을 정리하는 내부 도우미
  const pruneExpiredReservations = (nowMs: number) => {
    for (const [routeId, item] of pendingReservations.entries()) {
      if (!item.creating && item.expiresAt <= nowMs) {
        pendingReservations.delete(routeId);
      }
    }
  };

  // 설정 변경 구독: 메모리 캐시 갱신(실제 워크스페이스 ON/OFF 변경은 idle 메인 세션에만 반영)
  const stopSettingsWatch = settings.subscribe((state) => {
    if (state.status !== "ready") {
      return;
    }
    const prev = cachedSettings;
    cachedSettings = state.values;
    if (prev && didActivationScopeChange(prev, state.values)) {
      console.log(
        "[paseo-orchestrator] 워크스페이스 활성 범위가 변경되었습니다(새 대화 및 다시 열기 시 즉시 적용).",
      );
    }
  });

  // 초기 캐시 선로딩(실패해도 훅에서 안전하게 재시도)
  void settings
    .read()
    .then((state) => {
      if (state.status === "ready") {
        cachedSettings = state.values;
      }
    })
    .catch((error) => {
      console.error("[paseo-orchestrator] 초기 설정 캐시 로드 실패:", error);
    });

  const readEnabledWorkspaces = async (paseo: AgentToolContext["paseo"], ids: string[]) => {
    const names = new Map<string, string>();
    try {
      if (ids.length > 0) {
        for (const { id, title, name, projectDisplayName } of (await paseo.workspaces.list()).entries) {
          const label = title || name;
          names.set(id, projectDisplayName && projectDisplayName !== label ? `${projectDisplayName} · ${label}` : label);
        }
      }
    } catch (error) {
      console.error("[paseo-orchestrator] 워크스페이스 이름 조회 실패:", error);
    }
    return ids.map((id) => ({ id, name: names.get(id) ?? null }));
  };

  const liveFallbacks = (
    providers: AutoRankProviderInput[],
    values: OrchestratorSettingsValues | null,
    categories: OrchestratorCategory[] = values?.categories ?? [],
  ) => values?.autoFallbacks
    ? getAutoFallbacks(providers, categories)
    : {};

  // 설정 화면 및 팝오버용 프로바이더·모델·쿼터 지갑 카탈로그 RPC
  server.handle(catalogRpc, async (_input, { paseo }) => {
    const current = await settings.read();
    const values = current.status === "ready" ? current.values : null;
    const [snapshot, toolRegistry, enabledWorkspaces] =
      await Promise.all([
        readProvidersAndUsage(paseo),
        loadToolServerRegistry(),
        readEnabledWorkspaces(paseo, values?.enabledWorkspaceIds ?? []),
      ]);

    const { entries, rankProviders, providerMap, providerSnapshotFailed, quotaSummaries, fetchedAt } = snapshot;
    const unavailableModels = new Set(
      (values?.categories ?? []).flatMap((cat) => cat.candidates)
        .filter((c) => unavailableReason(providerMap, providerSnapshotFailed, c))
        .map((c) => `${c.provider}/${c.model}`),
    );
    const providers = entries.map((entry) => ({
      provider: entry.provider,
      label: entry.label ?? entry.provider,
      status: entry.status,
      enabled: entry.enabled !== false,
      modes: (entry.modes ?? []).map((mode) => ({
        id: mode.id,
        label: mode.label ?? mode.id,
        isUnattended: mode.isUnattended,
      })),
      defaultModeId: entry.defaultModeId ?? undefined,
    }));

    const models = entries.flatMap((entry) =>
      (entry.models ?? []).map((model) => ({
        provider: entry.provider,
        model: model.id,
        label: model.label ?? model.id,
        description: model.description,
        legacy: model.legacy,
        isDefault: model.isDefault,
        isSelectable: model.isSelectable,
        contextWindowMaxTokens: model.contextWindowMaxTokens,
        quotaPool: inferQuotaPool(entry.provider, model.id, "auto"),
        thinkingOptions: (model.thinkingOptions ?? []).map((opt) => ({
          id: opt.id,
          label: opt.label ?? opt.id,
        })),
        defaultThinkingOptionId: model.defaultThinkingOptionId ?? undefined,
      })),
    );

    const toolServers = [...toolRegistry].map(([name, { owners }]) => ({ name, owners }));
    return {
      settingsRevision: current.revision,
      providers,
      models,
      autoFallbacks: liveFallbacks(rankProviders, values),
      unavailableModels: [...unavailableModels],
      quotaPools: quotaSummaries,
      toolServers,
      workerHealth: healthTracker.getSnapshots(),
      enabledWorkspaces,
      fetchedAt,
    };
  });

  server.handle(resetHealthRpc, async ({ providerModel }) => {
    healthTracker.reset(providerModel);
    return { remaining: healthTracker.getSnapshots() };
  });

  const readUnhealthySet = (values: OrchestratorSettingsValues | null) =>
    values?.autoCircuitBreaker === false
      ? undefined
      : new Set(Object.keys(healthTracker.getUnhealthyModels()));

  // 현재 Paseo 프로바이더·모델 목록을 읽어 작업 카테고리별 최적 모델 순위를 자동 계산하는 RPC
  server.handle(autoRankRpc, async (input, { paseo }) => {
    const [{ rankProviders }, currentSettings] = await Promise.all([
      readProvidersAndUsage(paseo),
      settings.read(),
    ]);

    const baseCategories =
      currentSettings.status === "ready"
        ? currentSettings.values.categories
        : DEFAULT_CATEGORIES;

    const targetCategories = input.categoryDraft
      ? [
          {
            id: input.categoryDraft.id ?? "draft",
            label: input.categoryDraft.label,
            group: input.categoryDraft.group ?? "",
            description: input.categoryDraft.description ?? "",
            aliases: input.categoryDraft.aliases ?? [input.categoryDraft.label],
            requiresLocalGpu: input.categoryDraft.requiresLocalGpu ?? false,
            candidates: [],
          },
        ]
      : input.categoryId
        ? baseCategories.filter((cat) => cat.id === input.categoryId)
        : baseCategories;

    return recommendCategoryRankings({
      providers: rankProviders,
      categories: targetCategories,
      strategy: input.strategy,
      maxCandidates: input.maxCandidates,
      unhealthyModels: readUnhealthySet(
        currentSettings.status === "ready" ? currentSettings.values : null,
      ),
    });
  });

  type RouteCaller = { agent: { id: string; workspaceId: string | null }; paseo: AgentToolContext["paseo"] };

  /**
   * 순위표·한도·최근 실패·GPU 사용 상황으로 모델을 배정하고 자리를 예약합니다.
   * releaseOwn이 false면 같은 호출자가 동시에 맡긴 다른 작업의 예약을 풀지 않습니다.
   */
  const assignRoute = async (
    input: RouteInput,
    { agent, paseo }: RouteCaller,
    { releaseOwn = true, creating = false, instructions = "" } = {},
  ): Promise<{ error: string } | { result: ResolveRouteResult }> => {
    const currentSettings = await settings.read();
    if (currentSettings.status !== "ready") {
      return { error: `오케스트레이터 설정을 읽지 못했습니다: ${currentSettings.error}` };
    }

    const values: OrchestratorSettingsValues = currentSettings.values;
    cachedSettings = values;

    // 1. 실행 시점에도 워크스페이스 ON/OFF를 다시 확인해 OFF 전환 직후 호출을 즉시 차단합니다.
    if (!isOrchestratorActiveForWorkspace(values, agent.workspaceId)) {
      return { error: "현재 워크스페이스에서 오케스트레이터가 꺼져 있습니다(OFF). 채팅창 위 오케스트라 버튼이나 Settings → Plugins → Orchestrator에서 활성화하세요." };
    }

    const callerIsWorker = knownWorkerIds.has(agent.id);

    // 2. 입력 파일 절대 경로 존재 검증
    if (input.inputFiles && input.inputFiles.length > 0) {
      const fileCheck = await verifyInputFiles(input.inputFiles);
      if (fileCheck.missing.length > 0) {
        return { error: `지정한 입력 파일 중 존재하지 않는 경로가 있습니다: ${fileCheck.missing.join(", ")}. 경로를 추측하지 말고 사용자에게 확인하세요.` };
      }
    }

    // 3. 프로바이더 상태 및 캐시된 사용량 조회
    const [{ rankProviders, providerMap, providerSnapshotFailed, quotaSummaries }, toolRegistry, callerModel] =
      await Promise.all([
        readProvidersAndUsage(paseo),
        loadToolServerRegistry(),
        readAgentModel(agent.id, paseo),
      ]);

    // 4. 확정 카테고리와 호스트 전체 GPU 워커 + 예약 건수 집계
    const nowMs = Date.now();
    pruneExpiredReservations(nowMs);

    const plan = planRouteCategory(values, rankProviders, input.category, input.taskSummary, instructions);
    const matched = matchCategory(plan.settings.categories, plan.categoryQuery);
    const resolvedCategoryId =
      matched.kind === "exact" || matched.kind === "single"
        ? matched.category.id
        : plan.categoryQuery.trim().toLowerCase();

    // 직전 create_agent가 실패해 같은 에이전트가 재시도하는 경우 본인 이전 예약만 먼저 해제합니다.
    const previousRoute = input.retryOf ? recentRoutes.get(input.retryOf) : undefined;
    if (
      input.retryOf &&
      (previousRoute?.callerAgentId !== agent.id ||
        previousRoute.categoryId !== resolvedCategoryId)
    ) {
      return { error: `이 카테고리의 이전 배정 기록(${input.retryOf})을 찾지 못했습니다. retryOf를 빼고 excludeCandidates에 이미 시도한 provider/model을 넣어 다시 호출하세요.` };
    }
    const excludeCandidates = [
      ...(input.excludeCandidates ?? []),
      ...(previousRoute
        ? [...previousRoute.excludedCandidates, previousRoute.providerModel]
        : []),
    ];
    const failedQuotaPools = [
      ...(input.failedQuotaPools ?? []),
      ...(previousRoute?.failedQuotaPools ?? []),
    ];

    let authorModels: string[] | undefined;
    if (
      (matched.kind === "exact" || matched.kind === "single") &&
      matched.category.crossVendorReview
    ) {
      authorModels = input.authorModels?.length
        ? input.authorModels
        : previousRoute?.authorModels;
      if (!authorModels) {
        const delegated = findDelegatedAuthors(agent.id);
        if (delegated.length > 0 || !callerModel) {
          return { error: [
              "검수할 결과물을 누가 만들었는지 확정할 수 없습니다. authorModels에 실제로 만든 provider/model을 넣어 다시 호출하세요.",
              `- 이 대화의 모델: ${callerModel ?? "확인하지 못함"}`,
              `- 작업을 맡긴 모델: ${delegated.join(", ") || "없음"}`,
            ].join("\n") };
        }
        authorModels = [callerModel];
      }
    }

    if (input.retryOf && !pendingReservations.get(input.retryOf)?.managed) {
      pendingReservations.delete(input.retryOf);
    }
    if (previousRoute?.uncertain) {
      previousRoute.replaced = true;
    }
    const isRetryCall =
      releaseOwn &&
      !input.retryOf &&
      ((input.excludeCandidates && input.excludeCandidates.length > 0) ||
        (input.failedQuotaPools && input.failedQuotaPools.length > 0));
    if (isRetryCall) {
      for (const [existingRouteId, resv] of pendingReservations.entries()) {
        if (
          !resv.managed &&
          resv.callerAgentId === agent.id &&
          resv.categoryId === resolvedCategoryId
        ) {
          pendingReservations.delete(existingRouteId);
        }
      }
    }

    const gpuCategoryIds = new Set(
      values.categories.filter((c) => c.requiresLocalGpu).map((c) => c.id),
    );

    let activeCategoryWorkerCount = 0;
    let totalActiveGpuWorkerCount = 0;
    let agentListFailed = false;
    const seenAgentIds = new Set<string>();
    const listStartedAt = Date.now();

    try {
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const listRes = await paseo.agents.list({
          filter: {
            statuses: ["running", "initializing"],
            includeBackground: true,
          },
          includeBackground: true,
          page: cursor ? { limit: 100, cursor } : { limit: 100 },
        });
        for (const entry of listRes.entries) {
          if (seenAgentIds.has(entry.agent.id)) {
            continue;
          }
          seenAgentIds.add(entry.agent.id);
          const labels = entry.agent.labels ?? {};
          const catId = labels["orchestra.category"] ?? "";
          if (catId && catId === resolvedCategoryId) {
            activeCategoryWorkerCount += 1;
          }
          if (labels["orchestra.gpu"] === "true" || gpuCategoryIds.has(catId)) {
            totalActiveGpuWorkerCount += 1;
          }
        }
        if (!listRes.pageInfo?.hasMore || !listRes.pageInfo.nextCursor) {
          break;
        }
        cursor = listRes.pageInfo.nextCursor;
      }
    } catch (error) {
      agentListFailed = true;
      console.error("[paseo-orchestrator] 활성 에이전트 목록 조회 실패:", error);
    }

    // 아직 create_agent가 완료되기 전 예약된 건수 합산
    for (const resv of pendingReservations.values()) {
      if (resv.created && (resv.created.at < listStartedAt || seenAgentIds.has(resv.created.agentId))) {
        continue;
      }
      if (resv.categoryId === resolvedCategoryId) {
        activeCategoryWorkerCount += 1;
      }
      if (resv.requiresLocalGpu) {
        totalActiveGpuWorkerCount += 1;
      }
    }

    const routeId = `rt_${randomUUID().slice(0, 8)}`;
    const result = resolveCandidateForCategory({
      settings: plan.settings,
      autoFallbacks: matched.kind === "exact" || matched.kind === "single"
        ? liveFallbacks(rankProviders, values, [matched.category])[resolvedCategoryId]
        : undefined,
      categoryQuery: plan.categoryQuery,
      taskSummary: input.taskSummary,
      workspaceId: agent.workspaceId,
      callerIsWorker,
      providerMap,
      providerSnapshotFailed,
      quotaSummaries,
      activeCategoryWorkerCount,
      totalActiveGpuWorkerCount,
      agentListFailed,
      inputFiles: input.inputFiles,
      excludeCandidates,
      failedQuotaPools,
      authorModels,
      toolRegistry,
      toolUnsupportedProviders,
      callerModel,
      unhealthyModels: healthTracker.getUnhealthyModels(nowMs),
      restingPools: healthTracker.getRestingPools(nowMs),
      routeId,
      nowMs,
    });

    if (!result.ok) {
      return { result };
    }

    // 동시 호출 경합 방지용 2분 예약 등록(호출자 ID를 기록해 재시도 시 본인 예약만 해제)
    pendingReservations.set(routeId, {
      callerAgentId: agent.id,
      categoryId: result.category.id,
      requiresLocalGpu: result.category.requiresLocalGpu,
      expiresAt: nowMs + RESERVATION_TTL_MS,
      managed: !releaseOwn,
      creating,
    });

    // 부모 타임라인 배지 보강용 최근 배정 기록(최대 200건 유지)
    if (recentRoutes.size > 200) {
      const oldestKey = recentRoutes.keys().next().value;
      if (oldestKey) {
        recentRoutes.delete(oldestKey);
      }
    }
    healthTracker.setPool(result.createAgentArgs.provider, result.quotaPool);
    recentRoutes.set(routeId, {
      callerAgentId: agent.id,
      categoryLabel: result.category.label,
      categoryId: result.category.id,
      producesReviewableWork: producesReviewableWork(result.category),
      rank: result.rank,
      fallbackReason: result.fallbackReason,
      providerModel: result.createAgentArgs.provider,
      excludedCandidates: excludeCandidates,
      failedQuotaPools,
      authorModels,
    });

    return { result };
  };

  /** 에이전트를 만들지 못한 배정을 되돌립니다. 만든 것이 없으므로 결과물의 작성자로도 남기지 않습니다. */
  const releaseRoute = (routeId: string, error?: string) => {
    const reserved = pendingReservations.delete(routeId);
    const providerModel = recentRoutes.get(routeId)?.providerModel;
    recentRoutes.delete(routeId);
    if (reserved && error && providerModel) {
      healthTracker.recordFailure(providerModel, error);
    }
  };

  /** 생성 결과가 나온 예약을 일반 예약으로 되돌리고, 목록에 나타날 때까지의 시간을 새로 줍니다. */
  const settleReservation = (routeId: string) => {
    const reservation = pendingReservations.get(routeId);
    if (reservation) {
      reservation.managed = false;
      reservation.creating = false;
      reservation.expiresAt = Date.now() + RESERVATION_TTL_MS;
    }
  };

  const delegateTool = defineAgentTool({
    name: "delegate_task",
    title: "작업 맡기기",
    description:
      "작업 종류에 맞는 모델을 순위표·한도·최근 실패를 보고 고른 뒤 하위 작업자를 바로 만듭니다. 만들지 못하면 다음 순위로 자동으로 넘어갑니다. 끝나면 결과 판정과 보고가 이 대화로 옵니다.",
    input: delegateInputSchema,
    execute: (input, context) =>
      delegateTask(input, context, {
        assign: (routeInput) => assignRoute(routeInput, context, {
          releaseOwn: false, creating: true, instructions: input.instructions,
        }),
        release: releaseRoute,
        confirm: settleReservation,
        markUncertain: (routeId) => {
          settleReservation(routeId);
          const route = recentRoutes.get(routeId);
          if (route) route.uncertain = true;
        },
      }),
  });

  // 작업자를 만드는 방식을 직접 정해야 할 때 쓰는 배정 전용 도구
  const resolveRouteTool = defineAgentTool({
    name: "resolve_orchestrator_route",
    title: "오케스트레이터 모델 순위 배정",
    description:
      "설정된 작업 카테고리별 모델 우선순위표와 현재 프로바이더 상태·캐시된 쿼터·로컬 GPU 제한을 확인해 create_agent 호출에 그대로 쓸 인자(provider, settings, labels)와 briefPrefix를 반환합니다. 별도 worktree나 다른 워크스페이스처럼 create_agent를 직접 써야 할 때만 사용하고, 보통은 delegate_task를 쓰세요.",
    input: routeInputSchema,
    async execute(input, context) {
      const assigned = await assignRoute(input, context);
      if ("error" in assigned) {
        return { isError: true, text: assigned.error };
      }
      const { result } = assigned;

      if (!result.ok) {
        return { isError: true, text: describeRouteFailure(result), structuredContent: result };
      }

      const lines = [
        `배정 완료: [${result.category.label}] ${result.rank}순위 → ${result.createAgentArgs.provider} (mode: ${result.createAgentArgs.settings.modeId}, pool: ${result.quotaPool})`,
      ];
      if (result.callerAdvice) {
        lines.push(`위임 판단: ${result.callerAdvice}`);
      }
      if (result.fallbackReason) {
        lines.push(`폴백 사유: ${result.fallbackReason}`);
      }
      if (result.warnings.length > 0) {
        lines.push(`주의: ${result.warnings.join(" / ")}`);
      }
      lines.push(
        "",
        ...result.nextSteps,
        "",
        "createAgentArgs:",
        JSON.stringify(result.createAgentArgs, null, 2),
        "",
        "briefPrefix:",
        result.briefPrefix,
      );

      return {
        text: lines.join("\n"),
        structuredContent: { ...result, category: result.category.id },
      };
    },
  });

  // 현재 설정된 순위표와 쿼터 지갑 잔여 현황을 확인하는 보조 조회 도구
  const getRankingsTool = defineAgentTool({
    name: "get_orchestrator_rankings",
    title: "오케스트레이터 순위표 조회",
    description:
      "작업 카테고리별 모델 순위와 한도 지갑별 잔여량을 조회합니다. 사용자가 순위나 한도를 물을 때만 쓰고, 작업을 맡기기 전에 확인할 필요는 없습니다.",
    input: z.object({
      category: z.string().optional().describe("이 카테고리만 조회(비우면 전체)"),
    }),
    async execute(input, { agent, paseo }) {
      const currentSettings = await settings.read();
      if (currentSettings.status !== "ready") {
        return {
          isError: true,
          text: `설정 조회 실패: ${currentSettings.error}`,
        };
      }
      cachedSettings = currentSettings.values;
      let { categories } = currentSettings.values;
      if (input.category) {
        const matched = matchCategory(categories, input.category);
        if (matched.kind !== "exact" && matched.kind !== "single") {
          return { isError: true, text: `"${input.category}" 카테고리를 찾지 못했습니다. 비우면 전체를 보여 줍니다.` };
        }
        categories = [matched.category];
      }
      const { rankProviders, providerMap, providerSnapshotFailed, quotaSummaries } =
        await readProvidersAndUsage(paseo);
      const fallbacks = liveFallbacks(rankProviders, currentSettings.values, categories);
      const automaticModels = new Set(
        Object.values(fallbacks).flat().map((c) => `${c.provider}/${c.model}`),
      );
      const activeHere = isOrchestratorActiveForWorkspace(
        currentSettings.values,
        agent.workspaceId,
      );
      const workerHealth = healthTracker.getSnapshots();
      return {
        text: [
          `오케스트레이터 상태(현재 워크스페이스): ${activeHere ? "ON" : "OFF"} · 위임 방식: ${currentSettings.values.delegationMode === "active" ? "능동" : "수동"}`,
          ...(!input.category && automaticModels.size
            ? [`자동 예비 후보(작업별 순서는 개별 조회): ${[...automaticModels].join(", ")}`]
            : []),
          ...categories.map((cat) => {
            const extra = fallbacks[cat.id] ?? [];
            const chain = rankCandidates(cat.candidates, input.category ? extra : [])
              .map(({ rank, candidate, providerModel, automatic }) => {
                const missing = unavailableReason(providerMap, providerSnapshotFailed, candidate);
                return `${rank}. ${providerModel}${automatic ? " (자동 예비)" : ""}${missing ? " (사용 불가)" : ""}`;
              })
              .join(" → ");
            const gpuTag = cat.requiresLocalGpu ? " [GPU 동시 1건]" : "";
            const toolTag =
              cat.toolServers.length > 0 ? ` [도구: ${cat.toolServers.join(", ")}]` : "";
            const automatic = !input.category && extra.length ? ` · 자동 예비 ${extra.length}개` : "";
            return `- ${cat.id} (${cat.label})${gpuTag}${toolTag}: ${chain || "(후보 없음)"}${automatic}`;
          }),
          "",
          "쿼터 지갑 캐시:",
          ...(quotaSummaries.length > 0
            ? quotaSummaries.map((q) => `- ${q.label}: ${formatQuotaSummary(q)}`)
            : ["- 조회된 쿼터 캐시 없음"]),
          ...(workerHealth.length > 0 ? ["", "모델별 실행 결과:"] : []),
          ...workerHealth.map(
            (h) =>
              `- ${h.providerModel}: 성공 ${h.successCount} / 실패 ${h.failureCount} / 검증 미통과 ${h.unverifiedCount}${h.cooldownUntil ? ` (${h.cooldownUntil}까지 쉬는 중)` : ""}`,
          ),
        ].join("\n"),
      };
    },
  });

  // Paseo 연결은 훅에서만 받을 수 있어, 받은 것을 배정 연결에서도 씁니다.
  let hostPaseo: AgentToolContext["paseo"] | null = null;

  const closeRouteLink = serveRouteLink(async (request) => {
    if (request.type === "release") {
      releaseRoute(request.routeId, request.error);
      return { status: "released" };
    }
    if (!hostPaseo) {
      return { status: "unready", message: "오케스트라가 아직 준비되지 않았습니다." };
    }
    const caller = (await hostPaseo.agents.ref(request.callerAgentId).refresh())?.agent;
    const failedQuotaPools = request.failures.flatMap(
      ({ model, error }) => exhaustedPoolOf(model, error, healthTracker.poolOf(model)) ?? [],
    );
    const assigned = await assignRoute(
      {
        category: request.category,
        taskSummary: request.taskSummary,
        excludeCandidates: request.excludeCandidates,
        authorModels: request.authorModels,
        failedQuotaPools,
      },
      { agent: { id: request.callerAgentId, workspaceId: caller?.workspaceId ?? null }, paseo: hostPaseo },
      { releaseOwn: false },
    );
    if ("error" in assigned) {
      return { status: "inactive", message: assigned.error };
    }
    const { result } = assigned;
    if (result.ok) {
      const { provider, model, modeId, thinkingOptionId } = result.selected;
      return {
        status: "ok",
        routeId: result.routeId,
        choice: { provider, model, modeId, thinkingOptionId },
        labels: result.createAgentArgs.labels,
        rules: buildCategoryRules(result.category),
      };
    }
    const status =
      result.code === "gpu_busy" ? "busy" : result.code === "all_candidates_unavailable" ? "exhausted" : "inactive";
    return { status, message: result.message };
  });

  // 에이전트 세션 열기 훅:
  // 1) history는 건드리지 않음
  // 2) 워커 판정을 background 체크보다 먼저 수행하고, 부모가 워커인 create 시도는 하드 차단(throw)
  // 3) 옵트인 밖 워크스페이스는 메모리 캐시로 즉시 반환(0ms, SANARI/Unity 무영향)
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    hostPaseo = paseo;
    try {
      if (request.purpose === "history") {
        return undefined;
      }

      if (request.capabilities.mcpServers === false) {
        toolUnsupportedProviders.add(request.provider);
      } else if (request.capabilities.mcpServers) {
        toolUnsupportedProviders.delete(request.provider);
      }

      const isWorkerLabel = request.labels["orchestra.role"] === "worker";
      if (isWorkerLabel) {
        knownWorkerIds.add(request.agentId);
        workerLabels.set(request.agentId, request.labels);
      }

      const parentId = request.labels["paseo.parent-agent-id"];
      let parentIsWorker = Boolean(parentId && knownWorkerIds.has(parentId));

      // 플러그인 리로드 직후 메모리 캐시에 없더라도 create 시점에는 부모 라벨을 1회 확인합니다.
      if (!parentIsWorker && parentId && request.reason === "create") {
        try {
          const parentRefreshed = await paseo.agents.ref(parentId).refresh();
          if (parentRefreshed?.agent.labels?.["orchestra.role"] === "worker") {
            knownWorkerIds.add(parentId);
            parentIsWorker = true;
          }
        } catch {
          // 부모 조회 실패 시 다른 워크스페이스를 막지 않기 위해 Fail-Open
        }
      }

      // 의도적 하드 차단: 오직 "부모가 워커이고 새로 생성하는 순간"에만 throw합니다.
      if (parentIsWorker && request.reason === "create") {
        throw new WorkerRecursionBlockedError(
          "하위 작업자([ORCHESTRA_WORKER])는 추가 하위 에이전트를 생성할 수 없습니다.",
        );
      }

      // 자기 자신이 워커이거나 부모가 워커인 경우 배정 도구를 절대 붙이지 않습니다.
      if (isWorkerLabel || parentIsWorker) {
        knownWorkerIds.add(request.agentId);
        const toolNames = isWorkerLabel ? await readAllowedToolServers(request) : [];
        const existingServers = request.mcpServers ?? {};
        const { attach, missing } = selectToolServers({
          names: toolNames,
          provider: request.provider,
          supported: request.capabilities.mcpServers === true,
          registry: toolNames.length > 0 ? await loadToolServerRegistry() : new Map(),
          existing: existingServers,
        });
        const workerPrompt =
          !request.background && request.capabilities.appendSystemPrompt
            ? [
                "[ORCHESTRA_WORKER] 하위 작업자 세션입니다. 다른 에이전트를 생성하거나 호출하지 말고 맡은 작업만 수행한 뒤 마지막 답변에 결과를 작성하세요.",
                ...(missing.length > 0
                  ? [
                      `[ORCHESTRA_WORKER] 전용 도구 서버(${missing.join(", ")})를 이 세션에 붙이지 못했습니다. 그 도구가 꼭 필요한 작업이면 대신할 방법을 만들지 말고 실패로 보고하세요.`,
                    ]
                  : []),
              ]
            : [];
        if (workerPrompt.length === 0 && Object.keys(attach).length === 0) {
          return undefined;
        }
        return {
          ...request,
          mcpServers: { ...existingServers, ...attach },
          appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...workerPrompt],
        };
      }

      // 백그라운드 헬퍼와, 다른 플러그인이 하위 작업을 관리하는 팀장에는 배정 도구를 붙이지 않습니다.
      if (request.background || request.labels["orchestra.role"] === "lead") {
        return undefined;
      }

      // 메모리 캐시 우선 확인(옵트인 밖 워크스페이스 대기 시간 0)
      const values = await readCachedSettings();
      if (!values || !isOrchestratorActiveForWorkspace(values, request.workspaceId)) {
        return undefined;
      }

      const nextTools = request.capabilities.tools
        ? [...request.tools, delegateTool, resolveRouteTool, getRankingsTool]
        : request.tools;

      const nextPrompt = request.capabilities.appendSystemPrompt
        ? [...(request.appendSystemPrompt ?? []), LEAD_PROMPTS[values.delegationMode]]
        : request.appendSystemPrompt;

      return {
        ...request,
        tools: nextTools,
        appendSystemPrompt: nextPrompt,
      };
    } catch (error) {
      if (error instanceof WorkerRecursionBlockedError) {
        throw error;
      }
      // Fail-Open: 예기치 않은 오류가 에이전트 열기를 막지 않도록 로그만 남기고 통과시킵니다.
      console.error("[paseo-orchestrator] agent.open.before 오류:", error);
      return undefined;
    }
  });

  // 에이전트 생성 후 훅: 예약 해제 + 워커 캐시 등록 + 실제 모델/추천 모델 타임라인 배지 기록
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    try {
      const refreshed = await paseo.agents.ref(agent.id).refresh();
      const snapshot = refreshed?.agent;
      const labels = snapshot?.labels ?? {};
      const isWorker = labels["orchestra.role"] === "worker";
      if (isWorker) {
        knownWorkerIds.add(agent.id);
      }
      const snapshotModel = snapshot?.runtimeInfo?.model ?? snapshot?.model;
      const isLead = labels["orchestra.role"] === "lead";
      if ((isWorker || isLead) && snapshot && snapshotModel) {
        healthTracker.registerWorker(agent.id, `${snapshot.provider}/${snapshotModel}`);
      }

      const routeId = labels["orchestra.route"];
      const reservation = routeId ? pendingReservations.get(routeId) : undefined;
      if (reservation) {
        reservation.created = { agentId: agent.id, at: Date.now() };
      }
      const createdRoute = routeId ? recentRoutes.get(routeId) : undefined;
      if (createdRoute?.replaced) {
        // 이미 다른 모델에 다시 맡긴 작업이 뒤늦게 시작된 경우입니다.
        console.warn(`[paseo-orchestrator] 뒤늦게 만들어진 중복 작업자를 보관합니다: ${agent.id}`);
        await paseo.agents.ref(agent.id).archive();
        return;
      }
      if (createdRoute) {
        createdRoute.uncertain = false;
      }

      const parentId = agent.parentAgentId ?? labels["paseo.parent-agent-id"];
      if (!parentId) {
        return;
      }

      const values = cachedSettings ?? (await (async () => {
        const loaded = await settings.read();
        if (loaded.status === "ready") {
          cachedSettings = loaded.values;
          return loaded.values;
        }
        return null;
      })());
      if (!values || !isOrchestratorActiveForWorkspace(values, agent.workspaceId)) {
        return;
      }

      const routeInfo = routeId ? recentRoutes.get(routeId) : undefined;
      const actualProviderModel = snapshot && snapshotModel
        ? `${snapshot.provider}/${snapshotModel}`
        : agent.provider;
      const recommendedModel = routeInfo?.providerModel;
      const parsedRank = Number.parseInt(labels["orchestra.rank"] ?? "", 10);

      const timelineData: OrchestraTimelineData = isWorker || isLead
        ? {
            categoryLabel:
              routeInfo?.categoryLabel ??
              labels["orchestra.category_label"] ??
              labels["orchestra.category"] ??
              "위임 작업",
            rank: Number.isFinite(parsedRank) ? parsedRank : (routeInfo?.rank ?? null),
            providerModel: actualProviderModel,
            recommendedProviderModel:
              recommendedModel && recommendedModel !== actualProviderModel
                ? recommendedModel
                : undefined,
            workerTitle: agent.title ?? "하위 작업자",
            fallbackReason: routeInfo?.fallbackReason ?? labels["orchestra.fallback"],
          }
        : {
            categoryLabel: "직접 생성",
            rank: null,
            providerModel: actualProviderModel,
            workerTitle: agent.title ?? "하위 에이전트",
            unverifiedDirectCreate: true,
          };

      const timelineId = routeId ? `route-${routeId}-${agent.id.slice(0, 6)}` : `orchestra-${agent.id}`;
      await paseo.agents.ref(parentId).timeline.append({
        type: "plugin",
        id: timelineId,
        kind: "orchestra-route",
        version: 1,
        data: timelineData,
      });
    } catch (error) {
      console.error("[paseo-orchestrator] agent.create.after 타임라인 기록 실패:", error);
    }
  });

  server.addHook("agent.turn.before", async ({ agent }) => {
    if (knownWorkerIds.has(agent.id) || healthTracker.hasWorker(agent.id)) {
      healthTracker.startTurn(agent.id);
    }
  });

  /** 완료 구독이 없는 작업자의 소식을 부모 대화에 직접 남깁니다. */
  const notifyParent = async (paseo: AgentToolContext["paseo"], parentId: string, text: string) => {
    const parent = paseo.agents.ref(parentId);
    const send = () => parent.send(text, { activeTurnBehavior: "queue" });
    try {
      await send().catch(async (error) => {
        if (!/not found/i.test(String(error))) {
          throw error;
        }
        // 데몬이 다시 시작되면 부모가 메모리에 없으므로 세션을 연 뒤 다시 보냅니다.
        await parent.reload();
        await send();
      });
    } catch (error) {
      console.error("[paseo-orchestrator] 작업 결과를 메인 대화에 알리지 못했습니다:", error);
    }
  };

  /** 세션을 연 기록이 없어도(플러그인 다시 읽기 직후) 하위 에이전트라면 라벨로 확인합니다. */
  const readWorker = async (
    agent: { id: string; parentAgentId: string | null },
    paseo: AgentToolContext["paseo"],
  ) => {
    const known = knownWorkerIds.has(agent.id) || healthTracker.hasWorker(agent.id);
    if (!known && !agent.parentAgentId) {
      return null;
    }
    const snapshot = await paseo.agents
      .ref(agent.id)
      .refresh()
      .then((result) => result?.agent)
      .catch((error) => {
        console.error("[paseo-orchestrator] 작업자 조회 실패:", error);
        return undefined;
      });
    const labels = snapshot?.labels ?? workerLabels.get(agent.id) ?? {};
    if (!known && !["worker", "lead"].includes(labels["orchestra.role"] ?? "")) {
      return null;
    }
    const model = snapshot?.runtimeInfo?.model ?? snapshot?.model;
    if (snapshot && model && !healthTracker.hasWorker(agent.id)) {
      healthTracker.registerWorker(agent.id, `${snapshot.provider}/${model}`);
    }
    return {
      labels,
      providerModel:
        snapshot && model
          ? `${snapshot.provider}/${model}`
          : (healthTracker.modelOf(agent.id) ?? "모델 확인 실패"),
      labelsKnown: Boolean(snapshot) || workerLabels.has(agent.id),
      backgroundWorkCount: snapshot?.backgroundWork?.count ?? 0,
      archived: Boolean(snapshot?.archivedAt),
    };
  };

  const readTurnItems = async (
    agentId: string,
    turnId: string | null,
    paseo: AgentToolContext["paseo"],
  ): Promise<TurnItem[]> => {
    if (!turnId) {
      return [];
    }
    try {
      const page = await paseo.agents
        .ref(agentId)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      return page.entries.filter((entry) => entry.turnId === turnId).map((entry) => entry.item);
    } catch (error) {
      console.error("[paseo-orchestrator] 작업자 답변 조회 실패:", error);
      return [];
    }
  };

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    hostPaseo = paseo;
    const worker = await readWorker(agent, paseo);
    if (!worker) {
      return;
    }
    const { labels, providerModel, backgroundWorkCount } = worker;
    const category = (await readCachedSettings())?.categories.find(
      (item) => item.id === labels["orchestra.category"],
    );
    const report = judgeWorkerTurn(
      outcome,
      await readTurnItems(agent.id, turnId, paseo),
      category?.verification ?? verificationSchema.safeParse(labels["orchestra.verification"]).data,
      backgroundWorkCount,
    );
    const { verdict } = report;
    if (backgroundWorkCount === 0 || verdict.kind === "failed") {
      healthTracker.recordTurnOutcome(agent.id, verdict);
    }

    const parentId = agent.parentAgentId ?? labels["paseo.parent-agent-id"];
    // create_agent로 만든 작업자는 Paseo가 완료를 알리므로, 오류가 완료로 알려졌을 때만 바로잡습니다.
    // Studio의 작업자는 Studio가 직접 관리합니다.
    const correctsPaseo =
      worker.labelsKnown &&
      verdict.kind === "failed" &&
      outcome.kind === "completed" &&
      !labels["studio.role"];
    if (parentId && !worker.archived && (labels[REPORT_LABEL] === "parent" || correctsPaseo)) {
      await notifyParent(
        paseo,
        parentId,
        formatWorkerResult({
          report,
          agentId: agent.id,
          title: agent.title ?? "하위 작업",
          providerModel,
          routeId: labels["orchestra.route"],
          backgroundWorkCount,
        }),
      );
    }
  });

  server.addHook("agent.close.after", async ({ agent }) => {
    workerLabels.delete(agent.id);
  });

  // 무인 모드에서도 질문이나 승인 요청이 나오면 작업자가 멈추므로 메인 대화에 알립니다.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    const worker = await readWorker(agent, paseo);
    if (agent.parentAgentId && worker?.labels[REPORT_LABEL] === "parent") {
      await notifyParent(
        paseo,
        agent.parentAgentId,
        `[ORCHESTRA_RESULT] 맡긴 작업의 자동 알림입니다. 사용자가 보낸 글이 아닙니다.\n- 작업: ${agent.title ?? "하위 작업"} (agentId: ${agent.id})\n- 상태: 작업자가 승인이나 답을 기다리며 멈춰 있습니다(${request.title ?? request.name}). list_pending_permissions로 확인한 뒤 답하고, 사용자가 정할 일이면 사용자에게 물으세요.`,
      );
    }
  });

  return () => {
    closeRouteLink();
    stopSettingsWatch();
    knownWorkerIds.clear();
    workerLabels.clear();
    pendingReservations.clear();
    recentRoutes.clear();
    healthTracker.clearAll();
  };
}
