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
  autoRankStrategySchema,
  catalogRpc,
  DEFAULT_CATEGORIES,
  formatQuotaSummary,
  getQuotaPoolLabel,
  inferQuotaPool,
  isOrchestratorActiveForWorkspace,
  orchestratorSettings,
  resetHealthRpc,
  type OrchestraTimelineData,
  type OrchestratorSettingsValues,
  type QuotaPoolSummary,
  type ResolvedQuotaPool,
} from "./shared/orchestrator";
import { recommendCategoryRankings } from "./shared/auto-rank";
import {
  buildCategoryRules,
  matchCategory,
  producesReviewableWork,
  resolveCandidateForCategory,
  type ProviderAvailabilityMap,
  type ResolveRouteResult,
} from "./server/resolve";
import { serveRouteLink } from "./server/route-link";
import { isQuotaError, WorkerHealthTracker } from "./server/telemetry";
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

/**
 * 메인 AI가 어떤 카테고리가 있는지 알도록 도구 설명에 넣는 기본 목록.
 * 저장된 설정이 아니라 코드 기본값으로 고정해, 설정을 바꿔도 세션이 다시 열리지 않게 합니다.
 */
const DEFAULT_CATEGORY_HINT = DEFAULT_CATEGORIES.map((c) => `${c.id}(${c.label})`).join(", ");

const routeInputSchema = z.object({
  category: z
    .string()
    .min(1)
    .describe(
      `작업 카테고리 ID 또는 이름. 기본 목록: ${DEFAULT_CATEGORY_HINT}. 사용자가 설정에서 바꿨을 수 있으며, 맞는 항목이 없으면 현재 목록을 돌려줍니다.`,
    ),
  taskSummary: z.string().min(1).describe("위임할 작업의 한 줄 요약"),
  inputFiles: z
    .array(z.string())
    .optional()
    .describe("이미지나 문서 등 워커가 열어야 할 로컬 절대 경로 파일 목록"),
  excludeCandidates: z
    .array(z.string())
    .optional()
    .describe("직전 시도에서 실패해 제외할 provider/model 목록"),
  failedQuotaPools: z
    .array(z.string())
    .optional()
    .describe("실행 중 한도가 소진돼 제외할 쿼터 풀 목록 (예: gemini, antigravity-3p, claude)"),
  retryOf: z
    .string()
    .optional()
    .describe("실패했거나 검증을 통과하지 못한 이전 배정의 routeId. 이미 시도한 모델을 자동으로 제외합니다."),
  authorModels: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "검수 작업일 때, 검수할 결과물을 만든 provider/model 목록(예: antigravity/gemini-4-neon). 작성자와 다른 회사 모델을 먼저 배정합니다. 직접 만든 결과물이면 비워도 되고, 다른 모델에 맡긴 적이 있으면 꼭 적으세요.",
    ),
});
type RouteInput = z.infer<typeof routeInputSchema>;

/** 설정이 바뀌어도 세션이 다시 열리지 않도록 순위표를 넣지 않은 고정 지침. */
const LEAD_PROMPTS: Record<OrchestratorSettingsValues["delegationMode"], string> = {
  active: [
    "[ORCHESTRATOR_LEAD] 당신은 이 워크스페이스의 총괄(메인) 에이전트입니다. 요청을 받으면 먼저 직접 할 일과 맡길 일을 나누세요.",
    "1. 직접 처리: 짧은 질문·설명, 요구사항 정리, 설계·판단, 워커 결과 종합과 최종 보고, 명령 몇 번으로 끝나는 일(워커를 띄우는 비용이 더 큰 일).",
    "2. 가벼운 모델에 위임: 분량이 있는 git, file-ops, run-check, summary, quick-edit, code-explore 작업.",
    "3. 특화 모델에 위임: search, research, image-*, blender-3d, unity, animation, 그리고 동시에 진행할 수 있는 독립 작업.",
    "4. 다른 회사 모델에 검수 위임: 중요한 코드 변경은 code-review로 맡기고, authorModels에 실제로 만든 provider/model을 넣으세요.",
    "- 위임할 때는 반드시 먼저 resolve_orchestrator_route를 호출해 확정된 모델·설정·briefPrefix로 create_agent를 실행하세요. 작업별 전용 도구와 결과 확인 규칙이 함께 적용됩니다.",
  ].join("\n"),
  manual:
    "하위 작업을 다른 에이전트에 배정할 때는(git 올리기·파일 정리 같은 작은 일 포함) 먼저 resolve_orchestrator_route 도구를 호출해 확정된 모델·설정·briefPrefix로 create_agent를 실행하세요.",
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
      label: getQuotaPoolLabel(pool),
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
    const modelIds = new Set<string>((entry.models ?? []).map((m) => m.id));
    providerMap[entry.provider] = {
      status: entry.status,
      enabled: entry.enabled !== false,
      availableModels: modelIds.size > 0 ? modelIds : undefined,
    };
  }

  const fetchedAt =
    usageRes.status === "fulfilled" ? usageRes.value.fetchedAt : new Date().toISOString();
  const quotaSummaries =
    usageRes.status === "fulfilled"
      ? buildQuotaPoolSummaries(usageRes.value.providers, fetchedAt)
      : [];

  return { entries, providerMap, providerSnapshotFailed, quotaSummaries, fetchedAt };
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
      /** 예약으로 만든 에이전트. 그 전에 읽기 시작한 목록에는 아직 없을 수 있습니다. */
      created?: { agentId: string; at: number };
    }
  >();
  const healthTracker = new WorkerHealthTracker();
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
        .filter((route) => route.callerAgentId === callerAgentId && route.producesReviewableWork)
        .map((route) => route.providerModel),
    ),
  ];

  // 만료된 예약을 정리하는 내부 도우미
  const pruneExpiredReservations = (nowMs: number) => {
    for (const [routeId, item] of pendingReservations.entries()) {
      if (item.expiresAt <= nowMs) {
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

  // 설정 화면 및 팝오버용 프로바이더·모델·쿼터 지갑 카탈로그 RPC
  server.handle(catalogRpc, async (_input, { paseo }) => {
    const [{ entries, quotaSummaries, fetchedAt }, toolRegistry] = await Promise.all([
      readProvidersAndUsage(paseo),
      loadToolServerRegistry(),
    ]);

    const providers = entries.map((entry) => ({
      provider: entry.provider,
      label: entry.label ?? entry.provider,
      status: entry.status,
      enabled: entry.enabled !== false,
      modes: (entry.modes ?? []).map((mode) => ({
        id: mode.id,
        label: mode.label,
        isUnattended: mode.isUnattended,
      })),
      defaultModeId: entry.defaultModeId ?? undefined,
    }));

    const models = entries.flatMap((entry) =>
      (entry.models ?? []).map((model) => ({
        provider: entry.provider,
        model: model.id,
        label: model.label,
        description: model.description,
        legacy: model.legacy,
        isDefault: model.isDefault,
        isSelectable: model.isSelectable,
        contextWindowMaxTokens: model.contextWindowMaxTokens,
        quotaPool: inferQuotaPool(entry.provider, model.id, "auto"),
        thinkingOptions: (model.thinkingOptions ?? []).map((opt) => ({
          id: opt.id,
          label: opt.label,
        })),
        defaultThinkingOptionId: model.defaultThinkingOptionId ?? undefined,
      })),
    );

    const toolServers = [...toolRegistry].map(([name, { owners }]) => ({ name, owners }));
    return {
      providers,
      models,
      quotaPools: quotaSummaries,
      toolServers,
      workerHealth: healthTracker.getSnapshots(),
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
    const [{ entries }, currentSettings] = await Promise.all([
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
      providers: entries.map((entry) => ({
        provider: entry.provider,
        label: entry.label ?? entry.provider,
        status: entry.status,
        enabled: entry.enabled !== false,
        modes: (entry.modes ?? []).map((m) => ({
          id: m.id,
          label: m.label,
          isUnattended: m.isUnattended,
        })),
        defaultModeId: entry.defaultModeId ?? undefined,
        models: (entry.models ?? []).map((m) => ({
          id: m.id,
          label: m.label,
          description: m.description,
          legacy: m.legacy,
          isDefault: m.isDefault,
          isSelectable: m.isSelectable,
          contextWindowMaxTokens: m.contextWindowMaxTokens,
          thinkingOptions: (m.thinkingOptions ?? []).map((t) => ({
            id: t.id,
            label: t.label,
          })),
          defaultThinkingOptionId: m.defaultThinkingOptionId ?? undefined,
        })),
      })),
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
    { releaseOwn = true } = {},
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
    const [{ providerMap, providerSnapshotFailed, quotaSummaries }, toolRegistry, callerModel] =
      await Promise.all([
        readProvidersAndUsage(paseo),
        loadToolServerRegistry(),
        readAgentModel(agent.id, paseo),
      ]);

    // 4. 확정 카테고리와 호스트 전체 GPU 워커 + 예약 건수 집계
    const nowMs = Date.now();
    pruneExpiredReservations(nowMs);

    const matched = matchCategory(values.categories, input.category);
    const resolvedCategoryId =
      matched.kind === "exact" || matched.kind === "single"
        ? matched.category.id
        : input.category.trim().toLowerCase();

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

    if (input.retryOf) {
      pendingReservations.delete(input.retryOf);
    }
    const isRetryCall =
      releaseOwn &&
      !input.retryOf &&
      ((input.excludeCandidates && input.excludeCandidates.length > 0) ||
        (input.failedQuotaPools && input.failedQuotaPools.length > 0));
    if (isRetryCall) {
      for (const [existingRouteId, resv] of pendingReservations.entries()) {
        if (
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
      settings: values,
      categoryQuery: input.category,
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
    });

    // 부모 타임라인 배지 보강용 최근 배정 기록(최대 200건 유지)
    if (recentRoutes.size > 200) {
      const oldestKey = recentRoutes.keys().next().value;
      if (oldestKey) {
        recentRoutes.delete(oldestKey);
      }
    }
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

  // 메인 AI가 작업 위임 전 호출하는 라우팅 결정 도구
  const resolveRouteTool = defineAgentTool({
    name: "resolve_orchestrator_route",
    title: "오케스트레이터 모델 순위 배정",
    description:
      "설정된 작업 카테고리별 모델 우선순위표와 현재 프로바이더 상태·캐시된 쿼터·로컬 GPU 제한을 확인해 create_agent 호출에 그대로 쓸 인자(provider, settings, labels)와 briefPrefix를 반환합니다. 하위 에이전트를 띄우기 전에 먼저 호출하세요.",
    input: routeInputSchema,
    async execute(input, context) {
      const assigned = await assignRoute(input, context);
      if ("error" in assigned) {
        return { isError: true, text: assigned.error };
      }
      const { result } = assigned;

      // 실패 시에도 Claude 등 text만 받는 클라이언트에서 원인과 대안을 모두 볼 수 있게 상세 텍스트 작성
      if (!result.ok) {
        const failLines: string[] = [`배정 실패 (${result.code}): ${result.message}`];
        if (result.skipped && result.skipped.length > 0) {
          failLines.push("건너뛴 후보:");
          for (const s of result.skipped) {
            failLines.push(`- ${s.rank}순위 ${s.providerModel}: ${s.reason}`);
          }
        }
        if (result.availableCategories && result.availableCategories.length > 0) {
          failLines.push("사용 가능한 카테고리 목록:");
          for (const c of result.availableCategories) {
            failLines.push(`- ${c.id} (${c.label}): ${c.description}`);
          }
        }
        return {
          isError: true,
          text: failLines.join("\n"),
          structuredContent: result,
        };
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
        structuredContent: result,
      };
    },
  });

  // 현재 설정된 순위표와 쿼터 지갑 잔여 현황을 확인하는 보조 조회 도구
  const getRankingsTool = defineAgentTool({
    name: "get_orchestrator_rankings",
    title: "오케스트레이터 순위표 조회",
    description:
      "현재 설정된 작업 카테고리별 모델 우선순위표와 쿼터 지갑별 잔여 한도를 조회합니다.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      const currentSettings = await settings.read();
      if (currentSettings.status !== "ready") {
        return {
          isError: true,
          text: `설정 조회 실패: ${currentSettings.error}`,
        };
      }
      cachedSettings = currentSettings.values;
      const { quotaSummaries } = await readProvidersAndUsage(paseo);
      const activeHere = isOrchestratorActiveForWorkspace(
        currentSettings.values,
        agent.workspaceId,
      );
      const workerHealth = healthTracker.getSnapshots();
      return {
        text: [
          `오케스트레이터 상태(현재 워크스페이스): ${activeHere ? "ON" : "OFF"} · 위임 방식: ${currentSettings.values.delegationMode === "active" ? "능동" : "수동"}`,
          ...currentSettings.values.categories.map((cat) => {
            const chain = cat.candidates
              .map((c, idx) => `${idx + 1}. ${c.provider}/${c.model} (${c.modeId})`)
              .join(" → ");
            const gpuTag = cat.requiresLocalGpu ? " [GPU 동시 1건]" : "";
            const toolTag =
              cat.toolServers.length > 0 ? ` [도구: ${cat.toolServers.join(", ")}]` : "";
            return `- ${cat.label} (${cat.id})${gpuTag}${toolTag}: ${chain || "(후보 없음)"}`;
          }),
          "",
          "쿼터 지갑 캐시:",
          ...(quotaSummaries.length > 0
            ? quotaSummaries.map((q) => `- ${q.label}: ${formatQuotaSummary(q)}`)
            : ["- 조회된 쿼터 캐시 없음"]),
          ...(workerHealth.length > 0 ? ["", "모델별 실행 결과:"] : []),
          ...workerHealth.map(
            (h) =>
              `- ${h.providerModel}: 성공 ${h.successCount} / 실패 ${h.failureCount}${h.cooldownUntil ? ` (${h.cooldownUntil}까지 쉬는 중)` : ""}`,
          ),
        ].join("\n"),
        structuredContent: {
          enabled: currentSettings.values.enabled,
          activeInWorkspace: activeHere,
          delegationMode: currentSettings.values.delegationMode,
          workerHealth,
          categories: currentSettings.values.categories,
          quotaPools: quotaSummaries,
        },
      };
    },
  });

  // 현재 Paseo에 준비된 프로바이더·모델 목록을 읽어 카테고리별 자동 추천 순위를 계산하는 도구
  const recommendRankingsTool = defineAgentTool({
    name: "recommend_orchestrator_rankings",
    title: "오케스트레이터 모델 자동 추천",
    description:
      "현재 Paseo 호스트에서 사용 가능한 프로바이더와 모델 목록을 직접 읽어 작업 카테고리별 최적 모델 순위(1·2·3순위, 지갑 분산, 권한 모드, 사고 수준)를 자동 추천합니다.",
    input: z.object({
      strategy: autoRankStrategySchema
        .default("balanced")
        .describe("추천 성향: balanced(균형, 기본), quality(최고 성능), economy(속도·한도 절약)"),
      category: z
        .string()
        .optional()
        .describe("특정 카테고리 ID 또는 이름(비우면 전체 카테고리를 추천)"),
      maxCandidates: z
        .number()
        .int()
        .min(1)
        .max(6)
        .default(3)
        .describe("카테고리별 추천 후보 수(기본 3)"),
    }),
    async execute(input, { paseo }) {
      const [currentSettings, { entries }] = await Promise.all([
        settings.read(),
        readProvidersAndUsage(paseo),
      ]);
      const allCategories =
        currentSettings.status === "ready"
          ? currentSettings.values.categories
          : DEFAULT_CATEGORIES;

      let targetCategories = allCategories;
      if (input.category) {
        const matched = matchCategory(allCategories, input.category);
        if (matched.kind === "exact" || matched.kind === "single") {
          targetCategories = [matched.category];
        } else {
          return {
            isError: true,
            text: `"${input.category}" 카테고리를 정확히 찾지 못했습니다. category를 비우면 전체 카테고리를 추천합니다.`,
          };
        }
      }

      const result = recommendCategoryRankings({
        providers: entries.map((entry) => ({
          provider: entry.provider,
          label: entry.label ?? entry.provider,
          status: entry.status,
          enabled: entry.enabled !== false,
          modes: (entry.modes ?? []).map((m) => ({
            id: m.id,
            label: m.label,
            isUnattended: m.isUnattended,
          })),
          defaultModeId: entry.defaultModeId ?? undefined,
          models: (entry.models ?? []).map((m) => ({
            id: m.id,
            label: m.label,
            description: m.description,
            legacy: m.legacy,
            isDefault: m.isDefault,
            isSelectable: m.isSelectable,
            contextWindowMaxTokens: m.contextWindowMaxTokens,
            thinkingOptions: (m.thinkingOptions ?? []).map((t) => ({
              id: t.id,
              label: t.label,
            })),
            defaultThinkingOptionId: m.defaultThinkingOptionId ?? undefined,
          })),
        })),
        categories: targetCategories,
        strategy: input.strategy,
        maxCandidates: input.maxCandidates,
        unhealthyModels: readUnhealthySet(
          currentSettings.status === "ready" ? currentSettings.values : null,
        ),
      });

      const readySummary = result.detectedProviders
        .filter((p) => p.ready && p.eligibleModelCount > 0)
        .map((p) => `${p.label}(${p.eligibleModelCount}개)`)
        .join(", ");
      const changedCount = result.recommendations.filter((r) => r.changed).length;

      const lines = [
        `감지된 프로바이더: ${readySummary || "없음"} · 총 ${result.eligibleModelCount}개 최신 모델 · ${result.distinctPoolCount}개 한도 지갑`,
        `추천 성향: ${result.strategy} · 현재 설정과 다른 카테고리: ${changedCount}/${result.recommendations.length}개`,
        "",
        ...result.recommendations.map((rec) => {
          const chain = rec.candidates
            .map(
              (c, idx) =>
                `${idx + 1}. ${c.provider}/${c.model}${c.thinkingOptionId ? `(${c.thinkingOptionId})` : ""}`,
            )
            .join(" → ");
          return `- ${rec.categoryLabel} (${rec.categoryId})${rec.changed ? " [변경]" : ""}: ${chain || "(추천 불가)"}`;
        }),
        "",
        "적용 방법: Paseo의 Settings → Plugins → Orchestrator 화면 상단 '모델 자동 추천' 카드에서 한 번에 적용할 수 있습니다.",
      ];

      return {
        text: lines.join("\n"),
        structuredContent: result,
      };
    },
  });

  // Paseo 연결은 훅에서만 받을 수 있어, 받은 것을 배정 연결에서도 씁니다.
  let hostPaseo: AgentToolContext["paseo"] | null = null;

  const closeRouteLink = serveRouteLink(async (request) => {
    if (request.type === "release") {
      const reserved = pendingReservations.delete(request.routeId);
      const failedModel = recentRoutes.get(request.routeId)?.providerModel;
      // 실행하지 않은 배정이므로 결과물의 작성자로 남기지 않습니다.
      recentRoutes.delete(request.routeId);
      if (reserved && request.error && failedModel) {
        healthTracker.registerWorker(request.routeId, failedModel);
        healthTracker.recordTurnOutcome(request.routeId, { kind: "failed", error: { message: request.error } });
      }
      return { status: "released" };
    }
    if (!hostPaseo) {
      return { status: "unready", message: "오케스트라가 아직 준비되지 않았습니다." };
    }
    const caller = (await hostPaseo.agents.ref(request.callerAgentId).refresh())?.agent;
    const failedQuotaPools = request.failures
      .filter(({ error }) => isQuotaError(error))
      .map(({ model }) => {
        const [provider = "", id = ""] = model.split(/\/(.*)/);
        return inferQuotaPool(provider, id);
      });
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
        ? [...request.tools, resolveRouteTool, getRankingsTool, recommendRankingsTool]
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

  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    hostPaseo = paseo;
    // 세션을 열거나 만들 때 등록되므로, 여기에 없으면 집계 대상이 아닙니다.
    if (!knownWorkerIds.has(agent.id) && !healthTracker.hasWorker(agent.id)) {
      return;
    }
    if (!healthTracker.hasWorker(agent.id)) {
      const providerModel = await readAgentModel(agent.id, paseo);
      if (providerModel) {
        healthTracker.registerWorker(agent.id, providerModel);
      }
    }
    healthTracker.recordTurnOutcome(agent.id, outcome);
  });

  return () => {
    closeRouteLink();
    stopSettingsWatch();
    knownWorkerIds.clear();
    pendingReservations.clear();
    recentRoutes.clear();
    healthTracker.clearAll();
  };
}
