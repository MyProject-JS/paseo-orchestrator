import {
  getActiveQuota,
  inferQuotaPool,
  quotaKey,
  rankCandidates,
  type OrchestratorCandidate,
  type OrchestratorCategory,
  type OrchestratorSettingsValues,
  type QuotaPoolSummary,
  type ResolvedQuotaPool,
  type SdkProviderStatus,
  type VerificationKind,
} from "../shared/orchestrator";
import { inferVendor } from "../shared/auto-rank";
import type { UnhealthyModelEntry } from "./telemetry";
import type { ToolServerRegistry } from "./tool-servers";

/** 메인 모델과 배정된 워커의 관계. */
export type DelegationKind = "downshift" | "cross-vendor" | "same-model" | "standard";

/** 라우팅 판정에 필요한 프로바이더 가용성 정보(SDK 실제 타입 사용). */
export interface ProviderAvailabilityMap {
  [providerId: string]: {
    status: SdkProviderStatus;
    enabled: boolean;
    availableModels?: ReadonlySet<string>;
  };
}

/** 스냅샷 조회 실패 시에는 저장된 후보의 가용성을 단정하지 않습니다. */
export function unavailableReason(
  providers: ProviderAvailabilityMap,
  snapshotFailed: boolean | undefined,
  candidate: OrchestratorCandidate,
): string | undefined {
  const info = providers[candidate.provider.trim()];
  if (!info) return snapshotFailed ? undefined : "프로바이더가 현재 목록에 없음";
  if (!info.enabled) return "프로바이더 비활성화됨";
  if (info.status !== "ready") return `프로바이더 상태 불가(${info.status})`;
  if (info.availableModels && !info.availableModels.has(candidate.model.trim())) {
    return "해당 모델이 현재 카탈로그에 없음";
  }
  return undefined;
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
  autoFallbacks?: readonly OrchestratorCandidate[];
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
  // 검수할 결과물을 만든 provider/model 목록(crossVendorReview 카테고리에서만 사용)
  authorModels?: readonly string[];
  toolRegistry?: ToolServerRegistry;
  // 세션을 열 때 MCP 연결을 지원하지 않는다고 확인된 프로바이더
  toolUnsupportedProviders?: ReadonlySet<string>;
  // 호출한 메인 에이전트의 현재 provider/model
  callerModel?: string | null;
  // 연속 실패로 쉬고 있는 모델(key: 소문자 provider/model)
  unhealthyModels?: Readonly<Record<string, UnhealthyModelEntry>>;
  // 한도 오류로 함께 쉬고 있는 지갑
  restingPools?: Readonly<Partial<Record<ResolvedQuotaPool, UnhealthyModelEntry>>>;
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
  delegationKind: DelegationKind;
  callerAdvice?: string;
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

const VERIFICATION_STEPS: Record<Exclude<VerificationKind, "none" | "audit">, string> = {
  code: "변경한 부분에 맞는 테스트·타입 검사·빌드를 실제로 실행하고, 실행한 명령과 결과를 근거로 적으세요.",
  visual:
    "결과물을 렌더링하거나 캡처한 뒤 이미지를 직접 열어 잘림·겹침·비율·누락을 확인하고, 확인한 이미지 경로를 근거로 적으세요. 3D는 서로 다른 각도에서 두 장 이상 확인하세요.",
  sources:
    "핵심 주장마다 직접 열어 본 출처 URL을 적고, 중요한 내용은 서로 독립된 출처 두 곳 이상으로 확인하세요. 확인하지 못한 내용은 미확인으로 표시하세요.",
};

/** "provider/model" 표기에서 모델을 만든 회사를 구합니다. */
function vendorOf(providerModel: string): string {
  const [provider = "", ...model] = providerModel.trim().split("/");
  return inferVendor(provider, model.join("/") || provider);
}

/** 모델 이름으로 등급(3 최상위, 2 균형, 1 경량)을 추정합니다. "gemini" 속 "mini"는 제외합니다. */
function estimateModelTier(providerModel: string): number {
  const name = providerModel.toLowerCase();
  if (/(haiku|luna|helium|hydrogen|(?<![a-z])mini(?![a-z])|flash|lite|nano)/.test(name)) {
    return 1;
  }
  return /(opus|fable|astra|neon|carbon|(?<![a-z])pro(?![a-z])|ultra|max)/.test(name) ? 3 : 2;
}

function classifyDelegation(
  callerModel: string | null | undefined,
  selectedModel: string,
  category: OrchestratorCategory,
): { delegationKind: DelegationKind; callerAdvice?: string } {
  if (!callerModel) {
    return { delegationKind: "standard" };
  }
  if (callerModel.toLowerCase() === selectedModel.toLowerCase()) {
    return {
      delegationKind: "same-model",
      // 검수는 새 눈으로 보는 것이 목적이므로 직접 처리하라고 권하지 않습니다.
      callerAdvice: category.crossVendorReview
        ? undefined
        : `메인과 같은 모델(${selectedModel})입니다. 병렬 처리나 컨텍스트 분리가 목적이 아니면 직접 처리하는 편이 빠릅니다.`,
    };
  }
  if (estimateModelTier(selectedModel) < estimateModelTier(callerModel)) {
    return {
      delegationKind: "downshift",
      callerAdvice: `가벼운 모델(${selectedModel})에 맡겨 메인 모델의 한도와 컨텍스트를 아낍니다.`,
    };
  }
  return {
    delegationKind: vendorOf(selectedModel) === vendorOf(callerModel) ? "standard" : "cross-vendor",
  };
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
    ...buildCategoryRules(category, inputFiles, [VERIFICATION_FIRST_LINE]),
    "- 보고 형식: 결론부터 쓰고 전체를 3,500자 이내로 쓰세요. 넘치면 중요한 것부터 적고 무엇을 생략했는지 알리세요.",
  ];
  return lines.join("\n");
}

// 완료 알림은 앞부분만 전달될 수 있어 판정을 맨 앞에 쓰게 합니다.
const VERIFICATION_FIRST_LINE =
  '- 첫 줄 형식: 마지막 답변을 "검증: 통과 | 실패 | 미실시 — 근거" 중 하나로 시작하세요. 확인하지 않은 것을 통과로 적지 마세요.';

/** 작업 유형에 따라 달라지는 지시. 보고 형식은 호출하는 쪽이 정합니다. */
export function buildCategoryRules(
  category: OrchestratorCategory,
  inputFiles: readonly string[] = [],
  reportFormat: readonly string[] = [],
): string[] {
  const lines: string[] = [];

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
  if (category.id === "auto-pcb") {
    lines.push("- PCB는 설계 도구에서 수행한 ERC·DRC 검사와 남은 오류를 보고하세요. 검사를 실행할 수 없으면 미실시라고 적으세요.");
  }
  if (category.id === "auto-cad") {
    lines.push("- CAD는 도면의 단위와 주요 치수, 부품 간 간섭을 확인하고 확인할 수 없는 항목은 구분하세요.");
  }

  if (category.toolServers.length > 0) {
    lines.push(
      `- 전용 도구: ${category.toolServers.join(", ")} MCP 서버를 사용하는 작업입니다. 시작할 때 도구가 응답하는지 확인하고, 응답하지 않으면 다른 방법으로 대신하지 말고 원인을 보고하세요.`,
    );
  }
  if (category.verification === "audit") {
    lines.push(
      "- 읽기 전용: 파일을 고치거나 지우지 마세요. 발견한 항목마다 파일:줄, 심각도, 직접 확인했는지 추측인지를 적으세요.",
    );
  } else if (category.verification !== "none") {
    lines.push(
      `- 결과 확인: ${VERIFICATION_STEPS[category.verification]} 문제가 있으면 고친 뒤 다시 확인하되, 두 번 고쳐도 해결되지 않으면 실패로 보고하세요.`,
      ...reportFormat,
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

  return lines;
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
    quotaByPool.set(quotaKey(summary.pool, summary.provider), summary);
  }

  const skipped: Array<{ rank: number; providerModel: string; reason: string }> = [];
  type Picked = {
    rank: number;
    candidate: OrchestratorCandidate;
    pool: ResolvedQuotaPool;
    sameVendor: boolean;
  };
  let thresholdFallback: (Picked & { reason: string }) | null = null;
  let cooldownFallback: (Picked & { reason: string }) | null = null;

  const authorVendors = new Set(
    category.crossVendorReview ? (input.authorModels ?? []).map(vendorOf) : [],
  );
  const rankedCandidates = rankCandidates(category.candidates, input.autoFallbacks).map((entry) => ({
    ...entry,
    sameVendor: authorVendors.has(inferVendor(entry.candidate.provider, entry.candidate.model)),
  }));
  // 작성자와 같은 회사 모델은 빼지 않고 맨 뒤로 보내, 다른 후보가 없을 때만 씁니다.
  const orderedCandidates = [
    ...rankedCandidates.filter((item) => !item.sameVendor),
    ...rankedCandidates.filter((item) => item.sameVendor),
  ];
  const sameVendorSkips = (selected: { rank: number; sameVendor: boolean }) =>
    selected.sameVendor
      ? []
      : rankedCandidates
          .filter((item) => item.sameVendor && item.rank < selected.rank)
          .map(({ rank, providerModel }) => ({
            rank,
            providerModel,
            reason: "작성자와 같은 회사 모델이라 뒤로 미룸",
          }));
  const registry = input.toolRegistry;
  const commonWarnings: string[] = [];
  if (input.providerSnapshotFailed) {
    commonWarnings.push(
      "프로바이더 상태 스냅샷 조회 실패 — 가용성 미확인 상태로 후보를 선택했습니다.",
    );
  }
  const unregisteredTools = registry
    ? category.toolServers.filter((name) => !registry.has(name))
    : [];
  if (unregisteredTools.length > 0) {
    commonWarnings.push(
      `이 호스트에 등록되지 않은 도구 서버(${unregisteredTools.join(", ")})는 붙이지 못합니다.`,
    );
  }
  const SAME_VENDOR_WARNING =
    "다른 회사 모델을 쓸 수 없어 작성자와 같은 회사 모델이 검수합니다. 독립된 검수로 보기 어렵습니다.";

  const succeed = (picked: Picked, fallbackReason?: string, warnings: string[] = []) => {
    const passedOver = [
      ...sameVendorSkips(picked).filter(
        (item) => !skipped.some((entry) => entry.rank === item.rank),
      ),
      ...skipped.filter((entry) => entry.rank !== picked.rank),
    ];
    return buildSuccessResult({
      routeId: input.routeId,
      category,
      rank: picked.rank,
      candidate: picked.candidate,
      pool: picked.pool,
      workspaceId: input.workspaceId,
      inputFiles: input.inputFiles,
      callerModel: input.callerModel,
      skipped: passedOver,
      fallbackReason:
        fallbackReason ??
        (passedOver.map((s) => `${s.rank}순위(${s.providerModel}): ${s.reason}`).join(" / ") ||
          undefined),
      warnings: [
        ...commonWarnings,
        ...(picked.rank > category.candidates.length ? ["현재 모델 목록에서 자동으로 보충한 예비 후보입니다."] : []),
        ...(picked.sameVendor ? [SAME_VENDOR_WARNING] : []),
        ...warnings,
      ],
    });
  };

  for (const item of orderedCandidates) {
    const { candidate, rank, providerModel, sameVendor } = item;
    // 독립된 검수가 한도 여유보다 중요하므로, 한도가 조금 남은 다른 회사 모델이 있으면 그 모델을 씁니다.
    if (sameVendor && thresholdFallback && !thresholdFallback.sameVendor) {
      break;
    }
    const pool = inferQuotaPool(candidate.provider, candidate.model, candidate.quotaPool);

    if (excludedSet.has(providerModel.toLowerCase())) {
      skipped.push({ rank, providerModel, reason: "이전 시도 실패로 제외됨" });
      continue;
    }

    const poolKey = quotaKey(pool, candidate.provider);
    if (failedPoolSet.has(poolKey) || failedPoolSet.has(pool)) {
      skipped.push({ rank, providerModel, reason: `쿼터 풀(${pool}) 소진으로 제외됨` });
      continue;
    }
    const unavailable = unavailableReason(input.providerMap, input.providerSnapshotFailed, candidate);
    if (unavailable) {
      skipped.push({ rank, providerModel, reason: unavailable });
      continue;
    }

    const unattachableTools = input.toolUnsupportedProviders?.has(candidate.provider)
      ? category.toolServers.filter((name) => {
          const entry = registry?.get(name);
          return entry && !entry.owners.includes(candidate.provider);
        })
      : [];
    if (unattachableTools.length > 0) {
      skipped.push({
        rank,
        providerModel,
        reason: `필요한 도구(${unattachableTools.join(", ")})를 붙일 수 없음`,
      });
      continue;
    }

    // 캐시된 쿼터 한도 검사(usage 리포트 상태값은 "available"이 맞습니다)
    const quota = quotaByPool.get(poolKey) ?? quotaByPool.get(pool);
    let lowQuotaReason: string | null = null;
    if (quota && quota.status === "available") {
      const active = getActiveQuota(quota, nowMs);
      const isClaudeFable =
        candidate.provider === "claude" &&
        candidate.model.toLowerCase().includes("fable");

      // 1) 완전 소진(0% 이하)은 예비 후보(thresholdFallback)에서도 제외합니다.
      if (active.session !== null && active.session <= 0) {
        skipped.push({ rank, providerModel, reason: `세션 한도 소진(${pool})` });
        continue;
      }
      if (active.weekly !== null && active.weekly <= 0) {
        skipped.push({ rank, providerModel, reason: `주간 한도 소진(${pool})` });
        continue;
      }
      if (isClaudeFable && active.fableWeekly !== null && active.fableWeekly <= 0) {
        skipped.push({ rank, providerModel, reason: "Fable 주간 한도 소진(claude)" });
        continue;
      }

      // 2) 잔여량이 남아 있지만 임계치 미만이면 다음 후보를 먼저 보고, 없으면 예비로 사용합니다.
      const lowSession =
        active.session !== null && active.session < input.settings.minSessionRemainingPct;
      const lowWeekly =
        active.weekly !== null && active.weekly < input.settings.minWeeklyRemainingPct;
      const lowFableWeekly =
        isClaudeFable &&
        active.fableWeekly !== null &&
        active.fableWeekly < input.settings.minWeeklyRemainingPct;

      if (lowSession || lowWeekly || lowFableWeekly) {
        lowQuotaReason = lowSession
          ? `세션 잔여 ${active.session?.toFixed(1)}% < 임계치 ${input.settings.minSessionRemainingPct}%`
          : lowWeekly
            ? `주간 잔여 ${active.weekly?.toFixed(1)}% < 임계치 ${input.settings.minWeeklyRemainingPct}%`
            : `Fable 주간 잔여 ${active.fableWeekly?.toFixed(1)}% < 임계치 ${input.settings.minWeeklyRemainingPct}%`;
      }
    }

    const picked = { rank, candidate, pool, sameVendor };
    const unhealthy = input.settings.autoCircuitBreaker
      ? [input.unhealthyModels?.[providerModel.toLowerCase()], input.restingPools?.[pool]].find(
          (entry) => entry && entry.cooldownUntilMs > nowMs,
        )
      : undefined;
    if (unhealthy) {
      const minutes = Math.ceil((unhealthy.cooldownUntilMs - nowMs) / 60_000);
      const reason = `최근 실패로 ${minutes}분간 쉬는 중${unhealthy.lastError ? `: ${unhealthy.lastError}` : ""}`;
      skipped.push({ rank, providerModel, reason });
      cooldownFallback ??= { ...picked, reason };
      continue;
    }
    if (lowQuotaReason) {
      skipped.push({ rank, providerModel, reason: lowQuotaReason });
      thresholdFallback ??= { ...picked, reason: lowQuotaReason };
      continue;
    }

    const usesAntigravityQuota = pool === "gemini" || pool === "antigravity-3p";
    return succeed(
      picked,
      undefined,
      usesAntigravityQuota && quota?.status !== "available"
        ? ["Antigravity 쿼터 캐시 없음(수동 새로고침 정책상 자동 갱신하지 않음)."]
        : [],
    );
  }

  // 임계치 미만이지만 한도가 남은 후보
  if (thresholdFallback) {
    const scope = thresholdFallback.sameVendor || authorVendors.size === 0 ? "" : "다른 회사 ";
    return succeed(
      thresholdFallback,
      `임계치를 넘는 ${scope}후보가 없어 잔여량이 남아 있는 ${thresholdFallback.rank}순위 백업 선택 (${thresholdFallback.reason})`,
      [
        "설정된 최소 잔여 임계치 미만인 상태에서 실행합니다. 한도 초과 시 다음 후보로 재호출하세요.",
      ],
    );
  }

  // 모두 쉬는 중이면 작업이 막히지 않도록 가장 높은 순위를 다시 시도합니다.
  if (cooldownFallback) {
    return succeed(
      cooldownFallback,
      `쓸 수 있는 후보가 모두 최근 실패로 쉬는 중이라 ${cooldownFallback.rank}순위 재시도 (${cooldownFallback.reason})`,
      ["최근 실패한 모델을 다시 시도합니다. 또 실패하면 사용자에게 알리세요."],
    );
  }

  return {
    ok: false,
    code: "all_candidates_unavailable",
    message: `"${category.label}" 카테고리의 모든 후보가 현재 사용 불가 또는 한도 소진 상태입니다.`,
    skipped,
  };
}

/** 나중에 코드 검수 대상이 될 수 있는 결과물을 만드는 작업인지 판별합니다. */
export function producesReviewableWork(category: OrchestratorCategory): boolean {
  return category.verification === "code" || category.verification === "visual";
}

function buildNextSteps(
  category: OrchestratorCategory,
  routeId: string,
  providerModel: string,
): string[] {
  const steps = [
    "create_agent 호출 시 createAgentArgs의 필드를 그대로 전달하고, 필수 필드인 title(60자 이내)과 initialPrompt(맨 첫 줄에 briefPrefix를 그대로 붙인 뒤 작업 지시 작성)를 함께 넣으세요.",
    `완료(finished) 알림이 와도 응답이 비어 있거나 오류 문구뿐이면 실패입니다. 실패하면 retryOf에 "${routeId}"를 넣어 resolve_orchestrator_route를 다시 호출해 다음 순위로 재시도하세요. 'AI credits balance is too low'나 usage limit 같은 한도 소진이면 failedQuotaPools에 이 응답의 quotaPool 값도 함께 넣으세요.`,
  ];
  if (category.verification !== "none" && category.verification !== "audit") {
    steps.push(
      `워커 답변 첫머리의 "검증:" 줄과 근거를 확인하세요. 실패·미실시이거나 근거가 없으면 완료로 처리하지 말고, 남은 문제와 이미 바뀐 파일을 지시문에 적어 retryOf "${routeId}"로 다음 순위에 넘기세요. 전용 도구나 프로그램이 꺼져 있는 문제라면 모델을 바꾸지 말고 사용자에게 알리세요.`,
    );
  }
  if (producesReviewableWork(category)) {
    steps.push(
      `이 결과를 검수에 맡길 때는 authorModels에 "${providerModel}"을 넣어 다른 회사 모델이 배정되게 하세요.`,
    );
  }
  return steps.map((step, index) => `${index + 1}. ${step}`);
}

function buildSuccessResult(params: {
  routeId: string;
  category: OrchestratorCategory;
  rank: number;
  candidate: OrchestratorCandidate;
  pool: ResolvedQuotaPool;
  workspaceId: string | null;
  inputFiles?: readonly string[];
  callerModel?: string | null;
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
    "orchestra.verification": params.category.verification,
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
    ...classifyDelegation(params.callerModel, createAgentArgs.provider, params.category),
    fallbackReason: params.fallbackReason,
    warnings: params.warnings,
    skipped: params.skipped,
    createAgentArgs,
    briefPrefix: buildWorkerBriefPrefix(params.category, params.rank, params.inputFiles),
    nextSteps: buildNextSteps(params.category, params.routeId, createAgentArgs.provider),
  };
}

/** 텍스트만 읽는 모델도 원인과 대안을 알 수 있도록 배정 실패를 풀어 씁니다. */
export function describeRouteFailure(failure: ResolvedRouteFailure): string {
  return [
    `배정 실패 (${failure.code}): ${failure.message}`,
    ...(failure.skipped?.length
      ? ["건너뛴 후보:", ...failure.skipped.map((s) => `- ${s.rank}순위 ${s.providerModel}: ${s.reason}`)]
      : []),
    ...(failure.availableCategories?.length
      ? [
          "사용 가능한 카테고리 목록:",
          ...failure.availableCategories.map((c) => `- ${c.id} (${c.label}): ${c.description}`),
        ]
      : []),
  ].join("\n");
}
