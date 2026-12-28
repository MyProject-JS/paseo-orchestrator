import {
  inferQuotaPool,
  type OrchestratorCandidate,
  type OrchestratorCategory,
  type OrchestratorSettingsValues,
  type QuotaPoolSummary,
  type ResolvedQuotaPool,
  type SdkProviderStatus,
} from "../shared/orchestrator";

/** 라우팅 판정에 필요한 프로바이더 가용성 정보(SDK 실제 타입 사용). */
export interface ProviderAvailabilityMap {
  [providerId: string]: {
    status: SdkProviderStatus;
    enabled: boolean;
    availableModels?: ReadonlySet<string>;
  };
}

/** 카테고리 매칭 결과. */
export type CategoryMatchResult =
  | { kind: "exact" | "single"; category: OrchestratorCategory }
  | { kind: "none" }
  | { kind: "ambiguous"; matches: OrchestratorCategory[] };

/** 순수 라우팅 함수의 입력 파라미터. */
export interface ResolveRouteInput {
  settings: OrchestratorSettingsValues;
  categoryQuery: string;
  taskSummary: string;
  workspaceId: string | null;
  callerIsWorker: boolean;
  providerMap: ProviderAvailabilityMap;
  providerSnapshotFailed?: boolean;
  quotaSummaries: readonly QuotaPoolSummary[];
  // 호스트 전체에서 현재 running/initializing(또는 예약 중)인 동일 카테고리 워커 수
  activeCategoryWorkerCount: number;
  // 호스트 전체에서 모든 로컬 GPU 카테고리의 활성 워커 + 예약 합계
  totalActiveGpuWorkerCount: number;
  agentListFailed?: boolean;
  inputFiles?: readonly string[];
  excludeCandidates?: readonly string[];
  failedQuotaPools?: readonly string[];
  routeId: string;
  nowMs?: number;
}

/** 성공 시 반환되는 create_agent 전달용 인자 구조. */
export interface ResolvedRouteSuccess {
  ok: true;
  routeId: string;
  category: OrchestratorCategory;
  rank: number;
  selected: OrchestratorCandidate;
  quotaPool: ResolvedQuotaPool;
  fallbackReason?: string;
  warnings: string[];
  skipped: Array<{
    rank: number;
    providerModel: string;
    reason: string;
  }>;
  createAgentArgs: {
    provider: string;
    workspaceId?: string;
    settings: {
      modeId: string;
      thinkingOptionId?: string;
    };
    labels: Record<string, string>;
  };
  briefPrefix: string;
  // structuredContent만 읽는 모델(Claude 등)을 위한 필수 후속 절차 안내
  nextSteps: string[];
}

/** 실패 시 반환되는 구조화된 사유. */
export interface ResolvedRouteFailure {
  ok: false;
  code:
    | "worker_blocked"
    | "disabled"
    | "category_not_found"
    | "category_ambiguous"
    | "gpu_busy"
    | "no_candidates"
    | "all_candidates_unavailable";
  message: string;
  availableCategories?: Array<{ id: string; label: string; description: string }>;
  skipped?: Array<{ rank: number; providerModel: string; reason: string }>;
}

export type ResolveRouteResult = ResolvedRouteSuccess | ResolvedRouteFailure;

/**
 * id, label, aliases만 이용해 카테고리를 정확히 매칭합니다(설명문 검색 오탐 방지).
 * 정확 일치 우선 -> 부분 일치가 유일할 때만 선택하고, 0개 또는 2개 이상이면 모호/없음으로 반환합니다.
 */
export function matchCategory(
  categories: readonly OrchestratorCategory[],
  query: string,
): CategoryMatchResult {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return { kind: "none" };
  }

  // 1차: id, label, aliases 정확 일치
  const exactMatches = categories.filter((category) => {
    const keys = [category.id, category.label, ...(category.aliases ?? [])];
    return keys.some((k) => k.trim().toLowerCase() === normalized);
  });
  if (exactMatches.length === 1) {
    return { kind: "exact", category: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return { kind: "ambiguous", matches: exactMatches };
  }

  // 2차: id, label, aliases 부분 일치(설명문 및 역방향 포함 제거로 오탐 방지)
  const partialMatches = categories.filter((category) => {
    const keys = [category.id, category.label, ...(category.aliases ?? [])];
    return keys.some((k) => k.trim().toLowerCase().includes(normalized));
  });
  if (partialMatches.length === 1) {
    return { kind: "single", category: partialMatches[0]! };
  }
  if (partialMatches.length > 1) {
    return { kind: "ambiguous", matches: partialMatches };
  }

  return { kind: "none" };
}

/**
 * resetsAt 시각이 현재 시점을 이미 지났는지 확인합니다.
 * 지난 창은 이미 초기화됐을 가능성이 있으므로 "알 수 없음"으로 취급합니다.
 */
function isWindowStillActive(resetsAt: string | null, nowMs: number): boolean {
  if (!resetsAt) {
    return true;
  }
  const parsed = Date.parse(resetsAt);
  if (Number.isNaN(parsed)) {
    return true;
  }
  return parsed > nowMs;
}

/**
 * 워커 에이전트의 첫 지시문 맨 앞에 붙일 공통 안전 프리픽스를 생성합니다.
 * 반드시 첫 줄이 "[ORCHESTRA_WORKER]"로 시작해야 전역 규칙 예외 판정이 정확합니다.
 */
export function buildWorkerBriefPrefix(
  category: OrchestratorCategory,
  rank: number,
  inputFiles: readonly string[] = [],
): string {
  const lines: string[] = [
    `[ORCHESTRA_WORKER] 당신은 오케스트레이터가 "${category.label}" (${rank}순위) 작업으로 배정한 단일 하위 작업자입니다.`,
    "- 재위임 및 타 에이전트 호출 금지: 다른 에이전트를 생성(create_agent)하거나 호출(send_agent_prompt)하지 말고 맡은 작업만 직접 수행하세요. 마지막 답변에 작업 결과를 정리해 적으면 부모 에이전트에게 자동으로 전달됩니다. 보고는 한국어로 쓰세요.",
    "- 확인 창 없이 실행되는 설정입니다. 맡은 작업에 필요한 파일 수정은 그대로 하되, 삭제, 프로그램 설치, 시스템 설정 변경, 실행 중인 프로그램 종료는 지시문에 적힌 것만 하세요. 애매하면 하지 말고 보고하세요.",
  ];

  const isImageTask =
    category.id.includes("image") ||
    category.label.includes("이미지") ||
    category.description.includes("이미지");

  if (isImageTask) {
    lines.push(
      "- 이미지 작업 원칙: 입력 파일이 지정돼 있으면 먼저 열어 내용을 한 줄로 확인하세요. 파일을 열 수 없으면 추측하지 말고 즉시 실패로 보고하세요.",
      "- 원본 보존 원칙: 원본 이미지 파일은 덮어쓰지 말고 반드시 새 파일 경로로 저장하세요.",
    );
  }

  // 작은 일은 가벼운 모델이 맡으므로, 되돌리기 어려운 동작의 경계를 지시문에 못 박아 둡니다.
  if (category.id === "git") {
    lines.push(
      "- Git 원칙: 지시문에 적힌 저장소와 브랜치에서만 작업하고, 커밋 전에 git status로 올라갈 파일을 확인하세요.",
      "- 올릴 파일: 지시문이 파일을 따로 정하지 않았으면 새로 생긴 파일까지 모두 올리세요. 단, 비밀번호·키·.env 같은 비밀 파일과 100MB가 넘는 파일은 빼고, 무엇을 왜 뺐는지 보고하세요.",
      "- 금지: 강제 푸시, 기록 바꾸기(reset --hard, rebase, amend), 브랜치 삭제. 지시문에 푸시하라는 말이 없으면 커밋까지만 하세요. 푸시가 거절되면 억지로 밀지 말고 이유를 보고하세요.",
    );
  }
  if (category.id === "file-ops") {
    lines.push(
      "- 파일 정리 원칙: 지우기와 덮어쓰기는 지시문에 적힌 파일만 하세요. 대상이 애매하면 건드리지 말고 목록으로 보고하세요.",
    );
  }

  if (inputFiles.length > 0) {
    lines.push(`- 전달된 입력 파일: ${inputFiles.join(", ")}`);
  }

  if (category.requiresLocalGpu) {
    lines.push(
      "- GPU 보호 원칙: 로컬 RTX 4070(12GB VRAM)을 방송용 AI와 공유합니다. 무거운 GPU 작업 전에 nvidia-smi로 여유 VRAM을 먼저 확인하고, 부족하면 억지로 실행하지 말고 중단·보고하세요.",
    );
  }

  return lines.join("\n");
}

/**
 * 설정·가용성·캐시된 쿼터·호스트 전체 GPU 동시 실행 제한을 종합해 최적 후보 1건을 결정합니다.
 */
export function resolveCandidateForCategory(input: ResolveRouteInput): ResolveRouteResult {
  const nowMs = input.nowMs ?? Date.now();

  // 1. 하위 워커의 재위임 시도 원천 차단
  if (input.callerIsWorker) {
    return {
      ok: false,
      code: "worker_blocked",
      message:
        "하위 작업자([ORCHESTRA_WORKER])는 다른 에이전트를 재위임할 수 없습니다. 맡은 작업만 직접 수행하고 마지막 답변에 결과를 작성하세요.",
    };
  }

  // 2. 마스터 스위치 확인
  if (!input.settings.enabled) {
    return {
      ok: false,
      code: "disabled",
      message: "오케스트레이터가 현재 비활성화되어 있습니다.",
    };
  }

  // 3. 카테고리 확정(오탐 방지)
  const categoryList = input.settings.categories.map((c) => ({
    id: c.id,
    label: c.label,
    description: c.description,
  }));
  const matched = matchCategory(input.settings.categories, input.categoryQuery);
  if (matched.kind === "none") {
    return {
      ok: false,
      code: "category_not_found",
      message: `"${input.categoryQuery}"에 해당하는 작업 카테고리를 찾지 못했습니다. 아래 목록의 id로 다시 호출하세요.`,
      availableCategories: categoryList,
    };
  }
  if (matched.kind === "ambiguous") {
    const names = matched.matches.map((m) => `${m.id}(${m.label})`).join(", ");
    return {
      ok: false,
      code: "category_ambiguous",
      message: `"${input.categoryQuery}" 검색어가 여러 카테고리에 매칭됩니다(${names}). 아래 목록의 정확한 id로 다시 호출하세요.`,
      availableCategories: categoryList,
    };
  }
  const category = matched.category;

  // 4. 후보 목록 확인
  if (category.candidates.length === 0) {
    return {
      ok: false,
      code: "no_candidates",
      message: `"${category.label}" 카테고리에 등록된 모델 후보가 없습니다. Settings → Plugins → Orchestrator에서 후보를 추가해 주세요.`,
    };
  }

  // 5. 로컬 GPU 보호(Fail-Closed & 전체 GPU 카테고리 합산 동시 1건 제한)
  if (category.requiresLocalGpu) {
    if (input.agentListFailed) {
      return {
        ok: false,
        code: "gpu_busy",
        message: `"${category.label}" 카테고리는 로컬 GPU(RTX 4070)를 보호해야 하는데 활성 에이전트 목록 조회에 실패해 안전상 배정을 보류했습니다.`,
      };
    }
    if (input.totalActiveGpuWorkerCount >= 1) {
      return {
        ok: false,
        code: "gpu_busy",
        message: `로컬 GPU(RTX 4070) 보호를 위해 동시에 1건만 실행할 수 있습니다(현재 GPU 작업/예약 ${input.totalActiveGpuWorkerCount}건 진행 중). 기존 작업 완료 후 다시 시도하세요.`,
      };
    }
  }

  // 6. 카테고리별 동시 실행 상한 검사
  if (
    category.maxConcurrent !== null &&
    input.activeCategoryWorkerCount >= category.maxConcurrent
  ) {
    return {
      ok: false,
      code: "gpu_busy",
      message: `"${category.label}" 카테고리는 동시 실행 상한(${category.maxConcurrent}건)에 도달해 있습니다(현재 ${input.activeCategoryWorkerCount}건 진행 중). 기존 작업 완료 후 다시 시도하세요.`,
    };
  }

  const excludedSet = new Set(
    (input.excludeCandidates ?? []).map((item) => item.trim().toLowerCase()),
  );
  const failedPoolSet = new Set(
    (input.failedQuotaPools ?? []).map((item) => item.trim().toLowerCase()),
  );
  const quotaByPool = new Map<string, QuotaPoolSummary>();
  for (const summary of input.quotaSummaries) {
    quotaByPool.set(summary.pool, summary);
  }

  const skipped: Array<{ rank: number; providerModel: string; reason: string }> = [];
  let thresholdFallback: {
    rank: number;
    candidate: OrchestratorCandidate;
    pool: ResolvedQuotaPool;
    reason: string;
  } | null = null;

  for (let index = 0; index < category.candidates.length; index += 1) {
    const candidate = category.candidates[index]!;
    const rank = index + 1;
    const providerModel = `${candidate.provider}/${candidate.model}`;
    const pool = inferQuotaPool(candidate.provider, candidate.model, candidate.quotaPool);

    if (excludedSet.has(providerModel.toLowerCase())) {
      skipped.push({ rank, providerModel, reason: "이전 시도 실패로 제외됨" });
      continue;
    }

    if (failedPoolSet.has(pool)) {
      skipped.push({ rank, providerModel, reason: `쿼터 풀(${pool}) 소진으로 제외됨` });
      continue;
    }

    // 프로바이더 가용성 검사: Paseo SDK의 실제 준비 완료 상태값은 "ready"입니다.
    const providerInfo = input.providerMap[candidate.provider];
    if (providerInfo) {
      if (!providerInfo.enabled) {
        skipped.push({ rank, providerModel, reason: "프로바이더 비활성화됨" });
        continue;
      }
      if (providerInfo.status !== "ready") {
        skipped.push({
          rank,
          providerModel,
          reason: `프로바이더 상태 불가(${providerInfo.status})`,
        });
        continue;
      }
      if (
        providerInfo.availableModels &&
        providerInfo.availableModels.size > 0 &&
        !providerInfo.availableModels.has(candidate.model)
      ) {
        skipped.push({ rank, providerModel, reason: "해당 모델이 현재 카탈로그에 없음" });
        continue;
      }
    }

    // 캐시된 쿼터 한도 검사(usage 리포트 상태값은 "available"이 맞습니다)
    const quota = quotaByPool.get(pool);
    if (quota && quota.status === "available") {
      const sessionActive = isWindowStillActive(quota.sessionResetsAt, nowMs);
      const weeklyActive = isWindowStillActive(quota.weeklyResetsAt, nowMs);
      const sessionPct = sessionActive ? quota.sessionRemainingPct : null;
      const weeklyPct = weeklyActive ? quota.weeklyRemainingPct : null;

      if ((sessionPct !== null && sessionPct <= 0) || (weeklyPct !== null && weeklyPct <= 0)) {
        const exhaustedLabel =
          sessionPct !== null && sessionPct <= 0 ? "세션 한도 소진" : "주간 한도 소진";
        skipped.push({ rank, providerModel, reason: `${exhaustedLabel}(${pool})` });
        continue;
      }

      const lowSession =
        sessionPct !== null && sessionPct < input.settings.minSessionRemainingPct;
      const lowWeekly =
        weeklyPct !== null && weeklyPct < input.settings.minWeeklyRemainingPct;
      if (lowSession || lowWeekly) {
        const reasonText = lowSession
          ? `세션 잔여 ${sessionPct?.toFixed(1)}% < 임계치 ${input.settings.minSessionRemainingPct}%`
          : `주간 잔여 ${weeklyPct?.toFixed(1)}% < 임계치 ${input.settings.minWeeklyRemainingPct}%`;
        skipped.push({ rank, providerModel, reason: reasonText });
        if (!thresholdFallback) {
          thresholdFallback = { rank, candidate, pool, reason: reasonText };
        }
        continue;
      }

      // Claude Fable 모델은 전용 주간 한도 창(weekly_model_fable)도 추가로 확인합니다.
      if (
        candidate.provider === "claude" &&
        candidate.model.toLowerCase().includes("fable") &&
        quota.fableWeeklyRemainingPct !== undefined &&
        quota.fableWeeklyRemainingPct !== null &&
        isWindowStillActive(quota.fableWeeklyResetsAt ?? null, nowMs)
      ) {
        if (quota.fableWeeklyRemainingPct <= 0) {
          skipped.push({ rank, providerModel, reason: "Fable 주간 한도 소진(claude)" });
          continue;
        }
        if (quota.fableWeeklyRemainingPct < input.settings.minWeeklyRemainingPct) {
          const reasonText = `Fable 주간 잔여 ${quota.fableWeeklyRemainingPct.toFixed(1)}% < 임계치 ${input.settings.minWeeklyRemainingPct}%`;
          skipped.push({ rank, providerModel, reason: reasonText });
          if (!thresholdFallback) {
            thresholdFallback = { rank, candidate, pool, reason: reasonText };
          }
          continue;
        }
      }
    }

    const warnings: string[] = [];
    if (input.providerSnapshotFailed) {
      warnings.push("프로바이더 상태 스냅샷 조회 실패 — 가용성 미확인 상태로 후보를 선택했습니다.");
    }
    if ((pool === "gemini" || pool === "antigravity-3p") && (!quota || quota.status !== "available")) {
      warnings.push("Antigravity 쿼터 캐시 없음(수동 새로고침 정책상 자동 갱신하지 않음).");
    }
    const fallbackReason =
      skipped.length > 0
        ? skipped.map((s) => `${s.rank}순위(${s.providerModel}): ${s.reason}`).join(" / ")
        : undefined;

    return buildSuccessResult({
      routeId: input.routeId,
      category,
      rank,
      candidate,
      pool,
      workspaceId: input.workspaceId,
      inputFiles: input.inputFiles,
      skipped,
      fallbackReason,
      warnings,
    });
  }

  // 모든 후보가 임계치 미만이지만 > 0%인 백업 후보가 있으면 경고와 함께 선택
  if (thresholdFallback) {
    const warnings = [
      "설정된 최소 잔여 임계치 미만인 상태에서 실행합니다. 한도 초과 시 다음 후보로 재호출하세요.",
    ];
    if (input.providerSnapshotFailed) {
      warnings.push("프로바이더 상태 스냅샷 조회 실패 — 가용성 미확인 상태로 후보를 선택했습니다.");
    }
    return buildSuccessResult({
      routeId: input.routeId,
      category,
      rank: thresholdFallback.rank,
      candidate: thresholdFallback.candidate,
      pool: thresholdFallback.pool,
      workspaceId: input.workspaceId,
      inputFiles: input.inputFiles,
      skipped,
      fallbackReason: `모든 후보가 임계치 미만이어서 잔여량이 남아 있는 ${thresholdFallback.rank}순위 백업 선택 (${thresholdFallback.reason})`,
      warnings,
    });
  }

  return {
    ok: false,
    code: "all_candidates_unavailable",
    message: `"${category.label}" 카테고리의 모든 후보가 현재 사용 불가 또는 한도 소진 상태입니다.`,
    skipped,
  };
}

function buildSuccessResult(params: {
  routeId: string;
  category: OrchestratorCategory;
  rank: number;
  candidate: OrchestratorCandidate;
  pool: ResolvedQuotaPool;
  workspaceId: string | null;
  inputFiles?: readonly string[];
  skipped: Array<{ rank: number; providerModel: string; reason: string }>;
  fallbackReason?: string;
  warnings: string[];
}): ResolvedRouteSuccess {
  const settingsObj: { modeId: string; thinkingOptionId?: string } = {
    modeId: params.candidate.modeId,
  };
  if (params.candidate.thinkingOptionId) {
    settingsObj.thinkingOptionId = params.candidate.thinkingOptionId;
  }

  const labels: Record<string, string> = {
    "orchestra.role": "worker",
    "orchestra.depth": "1",
    "orchestra.category": params.category.id,
    "orchestra.category_label": params.category.label,
    "orchestra.gpu": params.category.requiresLocalGpu ? "true" : "false",
    "orchestra.rank": String(params.rank),
    "orchestra.route": params.routeId,
  };
  if (params.fallbackReason) {
    labels["orchestra.fallback"] = params.fallbackReason.slice(0, 180);
  }

  const createAgentArgs: ResolvedRouteSuccess["createAgentArgs"] = {
    provider: `${params.candidate.provider}/${params.candidate.model}`,
    settings: settingsObj,
    labels,
  };
  if (params.workspaceId) {
    createAgentArgs.workspaceId = params.workspaceId;
  }

  return {
    ok: true,
    routeId: params.routeId,
    category: params.category,
    rank: params.rank,
    selected: params.candidate,
    quotaPool: params.pool,
    fallbackReason: params.fallbackReason,
    warnings: params.warnings,
    skipped: params.skipped,
    createAgentArgs,
    briefPrefix: buildWorkerBriefPrefix(params.category, params.rank, params.inputFiles),
    nextSteps: [
      "1. create_agent 호출 시 createAgentArgs의 필드를 그대로 전달하고, 필수 필드인 title(60자 이내)과 initialPrompt(맨 첫 줄에 briefPrefix를 그대로 붙인 뒤 작업 지시 작성)를 함께 넣으세요.",
      "2. 워커 완료(finished) 알림이 오더라도 응답이 비어 있거나 오류 문구뿐이면 실패입니다. 'agent executor error' 같은 실행 오류면 excludeCandidates에 그 모델을, 'AI credits balance is too low'나 usage limit 같은 한도 소진이면 failedQuotaPools에 이 응답의 quotaPool 값을 넣어 resolve_orchestrator_route를 다시 호출해 다음 순위로 재시도하세요.",
    ],
  };
}
