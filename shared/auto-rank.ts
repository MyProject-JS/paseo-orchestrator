import {
  inferQuotaPool,
  quotaKey,
  resolveUnattendedModeId,
  usesAutoFallbacks,
  type AutoRankCategoryResult,
  type AutoRankProviderSummary,
  type AutoRankStrategy,
  type OrchestratorCandidate,
  type OrchestratorCategory,
  type ResolvedQuotaPool,
  type VerificationKind,
} from "./orchestrator";

/** 자동 추천 엔진에 전달하는 단일 모델 메타데이터. */
export interface AutoRankModelInput {
  id: string;
  label: string;
  description?: string;
  legacy?: boolean;
  isDefault?: boolean;
  isSelectable?: boolean;
  contextWindowMaxTokens?: number;
  thinkingOptions?: ReadonlyArray<{ id: string; label?: string }>;
  defaultThinkingOptionId?: string | null;
}

/** 자동 추천 엔진에 전달하는 프로바이더 스냅샷 항목. */
export interface AutoRankProviderInput {
  provider: string;
  label?: string;
  status: string;
  enabled: boolean;
  modes?: ReadonlyArray<{ id: string; label?: string; isUnattended?: boolean }>;
  defaultModeId?: string | null;
  models?: ReadonlyArray<AutoRankModelInput>;
}

/** 순위를 계산할 작업 카테고리 입력(저장된 카테고리 또는 신규 초안). */
export interface AutoRankCategoryInput {
  id: string;
  label: string;
  group?: string;
  description?: string;
  aliases?: readonly string[];
  requiresLocalGpu?: boolean;
  candidates?: readonly OrchestratorCandidate[];
}

export interface AutoRankResult {
  strategy: AutoRankStrategy;
  generatedAt: string;
  detectedProviders: AutoRankProviderSummary[];
  eligibleModelCount: number;
  distinctPoolCount: number;
  recommendations: AutoRankCategoryResult[];
}

type CapabilityDimension =
  | "coding"
  | "reasoning"
  | "fast"
  | "everyday"
  | "writing"
  | "search"
  | "vision"
  | "computerUse";

type CapabilityScores = Record<CapabilityDimension, number>;
type ModelTier = "flagship" | "balanced" | "fast";
type EffortLevel = "low" | "medium" | "high" | "xhigh";

interface ProfiledModel {
  modelText: string;
  provider: string;
  providerLabel: string;
  model: string;
  label: string;
  modeId: string;
  quotaPool: ResolvedQuotaPool;
  vendor: string;
  tier: ModelTier;
  legacy: boolean;
  isDefault: boolean;
  scores: CapabilityScores;
  thinkingIds: readonly string[];
  defaultThinkingOptionId?: string;
}

interface ArchetypeSpec {
  id: string;
  label: string;
  weights: Partial<Record<CapabilityDimension, number>>;
  effort: EffortLevel;
  /** fast 모델일 때 사고 수준을 한 단계 올려 품질을 보완할지 여부 */
  boostFastEffort?: boolean;
  /** 코딩 1순위와 다른 벤더에 가산점을 부여해 교차 검수를 유도할지 여부 */
  preferCrossVendorFromCoding?: boolean;
}

const ARCHETYPES: Record<string, ArchetypeSpec> = {
  pcb: {
    id: "pcb",
    label: "PCB·회로 설계",
    weights: { reasoning: 0.5, coding: 0.35, vision: 0.15 },
    effort: "xhigh",
  },
  cad: {
    id: "cad",
    label: "CAD·기구 설계",
    weights: { coding: 0.4, reasoning: 0.35, vision: 0.15, computerUse: 0.1 },
    effort: "high",
  },
  general: {
    id: "general",
    label: "종합 판단",
    weights: { reasoning: 0.55, everyday: 0.2, coding: 0.15, writing: 0.1 },
    effort: "high",
  },
  "chore-fast": {
    id: "chore-fast",
    label: "고속·저비용 단순 작업",
    weights: { fast: 0.72, everyday: 0.2, coding: 0.08 },
    effort: "medium",
  },
  summary: {
    id: "summary",
    label: "고속 요약·정리",
    weights: { fast: 0.62, everyday: 0.23, writing: 0.15 },
    effort: "medium",
    boostFastEffort: true,
  },
  "quick-edit": {
    id: "quick-edit",
    label: "빠른 수정·탐색",
    weights: { everyday: 0.52, coding: 0.25, fast: 0.23 },
    effort: "medium",
    boostFastEffort: true,
  },
  translate: {
    id: "translate",
    label: "다국어 번역",
    weights: { writing: 0.42, everyday: 0.38, fast: 0.2 },
    effort: "medium",
  },
  writing: {
    id: "writing",
    label: "창작·문장 다듬기",
    weights: { writing: 0.62, reasoning: 0.23, everyday: 0.15 },
    effort: "medium",
  },
  documents: {
    id: "documents",
    label: "보고서·문서 제작",
    weights: { everyday: 0.42, writing: 0.38, vision: 0.2 },
    effort: "high",
  },
  spreadsheet: {
    id: "spreadsheet",
    label: "엑셀·데이터 정리",
    weights: { everyday: 0.4, coding: 0.35, reasoning: 0.25 },
    effort: "high",
  },
  "web-search": {
    id: "web-search",
    label: "웹 검색·사실 확인",
    weights: { search: 0.65, fast: 0.2, reasoning: 0.15 },
    effort: "high",
  },
  "deep-research": {
    id: "deep-research",
    label: "심층 비교 조사",
    weights: { search: 0.5, reasoning: 0.35, writing: 0.15 },
    effort: "xhigh",
  },
  "planning-debug": {
    id: "planning-debug",
    label: "설계·원인 분석",
    weights: { reasoning: 0.5, coding: 0.45, everyday: 0.05 },
    effort: "high",
  },
  coding: {
    id: "coding",
    label: "기능 구현·개발",
    weights: { coding: 0.6, reasoning: 0.3, computerUse: 0.1 },
    effort: "high",
  },
  "code-review": {
    id: "code-review",
    label: "교차 코드 검수",
    weights: { reasoning: 0.48, coding: 0.37, search: 0.15 },
    effort: "xhigh",
    preferCrossVendorFromCoding: true,
  },
  "ui-web": {
    id: "ui-web",
    label: "UI·웹 화면 구현",
    weights: { coding: 0.45, vision: 0.35, writing: 0.2 },
    effort: "high",
  },
  "vision-review": {
    id: "vision-review",
    label: "이미지 인식·시각 검수",
    weights: { vision: 0.72, reasoning: 0.18, writing: 0.1 },
    effort: "high",
  },
  "vision-ocr": {
    id: "vision-ocr",
    label: "캡처·OCR 읽기",
    weights: { vision: 0.42, computerUse: 0.33, fast: 0.25 },
    effort: "medium",
    boostFastEffort: true,
  },
  "visual-create": {
    id: "visual-create",
    label: "이미지·영상·3D 제작",
    weights: { vision: 0.48, computerUse: 0.28, coding: 0.24 },
    effort: "medium",
  },
  "visual-complex": {
    id: "visual-complex",
    label: "복합 영상·3D 파이프라인",
    weights: { vision: 0.45, coding: 0.3, computerUse: 0.25 },
    effort: "high",
  },
  "motion-vtuber": {
    id: "motion-vtuber",
    label: "캐릭터 모션·리깅",
    weights: { coding: 0.4, vision: 0.35, reasoning: 0.25 },
    effort: "high",
  },
};

const CATEGORY_TO_ARCHETYPE: Record<string, string> = {
  "auto-general": "general",
  "auto-pcb": "pcb",
  "auto-cad": "cad",
  git: "chore-fast",
  "file-ops": "chore-fast",
  "run-check": "chore-fast",
  summary: "summary",
  "quick-edit": "quick-edit",
  "code-explore": "quick-edit",
  translate: "translate",
  writing: "writing",
  prompt: "writing",
  documents: "documents",
  spreadsheet: "spreadsheet",
  search: "web-search",
  research: "deep-research",
  planning: "planning-debug",
  debug: "planning-debug",
  coding: "coding",
  unity: "coding",
  "ai-setup": "coding",
  "code-review": "code-review",
  "ui-web": "ui-web",
  "image-vision": "vision-review",
  "image-read": "vision-ocr",
  "image-edit": "visual-create",
  "image-generate": "visual-create",
  animation: "visual-complex",
  "blender-3d": "visual-complex",
  vtuber: "motion-vtuber",
};

/** 실행 실패가 확인됐거나 하위 워커로 부적합한 모델인지 판별합니다. */
export function isBlockedWorkerModel(provider: string, modelId: string, label?: string): boolean {
  const normProvider = provider.toLowerCase();
  const normId = modelId.toLowerCase();
  const normLabel = (label ?? "").toLowerCase();

  // Antigravity 3P의 claude-opus-5-5는 실행 실패가 반복 확인돼 제외합니다.
  if (normProvider === "antigravity" && normId === "claude-opus-5-5") {
    return true;
  }

  // 오케스트레이터 전용 메타 모델은 단일 하위 워커로 부적합합니다.
  if (normId.includes("orchestrator") || normLabel.includes("orchestrator")) {
    return true;
  }

  return false;
}

/** 모델 ID에서 계열 이름과 버전 숫자 배열을 추출해 동일 계열 구버전을 식별합니다. */
function parseModelFamilyVersion(modelId: string): { familyKey: string; version: number[] } {
  const stripped = modelId.toLowerCase().replace(/\[[^\]]+\]/g, "");
  const tokens = stripped.split(/[-_]+/).filter(Boolean);
  const version: number[] = [];
  const familyParts: string[] = [];

  for (const token of tokens) {
    if (/^\d+(?:\.\d+)*$/.test(token)) {
      for (const piece of token.split(".")) {
        const num = Number.parseInt(piece, 10);
        if (Number.isFinite(num)) {
          version.push(num);
        }
      }
    } else {
      familyParts.push(token);
    }
  }

  return {
    familyKey: familyParts.join("-") || stripped,
    version,
  };
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) {
      return av - bv;
    }
  }
  return 0;
}

function isExplicitLegacyModel(model: AutoRankModelInput): boolean {
  if (model.legacy === true) {
    return true;
  }
  const desc = (model.description ?? "").toLowerCase();
  return (
    desc.includes("previous generation") ||
    desc.includes("previous release") ||
    /\blegacy\b/.test(desc) ||
    /\bdeprecated\b/.test(desc)
  );
}

function clampScore(value: number): number {
  return Math.max(10, Math.min(100, Math.round(value * 10) / 10));
}

export function inferVendor(provider: string, modelId: string): string {
  const id = modelId.toLowerCase();
  if (id.includes("claude") || provider.toLowerCase() === "claude") {
    return "anthropic";
  }
  if (id.includes("gemini") || id.includes("gemma")) {
    return "google";
  }
  if (id.includes("gpt") || /^o[1-9]/.test(id) || provider.toLowerCase() === "codex") {
    return "openai";
  }
  if (id.includes("deepseek")) {
    return "deepseek";
  }
  if (id.includes("qwen")) {
    return "qwen";
  }
  if (id.includes("mistral") || id.includes("devstral") || id.includes("codestral")) {
    return "mistral";
  }
  return provider.toLowerCase();
}

/**
 * 모델의 ID·설명·컨텍스트·사고 수준 메타데이터로부터 8개 영역 점수와 등급을 산출합니다.
 * 알려진 최신 모델군은 벤치마크 기반 기준점을 쓰고, 처음 보는 미래/외부 모델은 휴리스틱으로 추정합니다.
 */
function buildModelProfile(
  providerEntry: AutoRankProviderInput,
  model: AutoRankModelInput,
  isLegacy: boolean,
): ProfiledModel {
  const provider = providerEntry.provider;
  const providerLabel = providerEntry.label ?? provider;
  const id = model.id.toLowerCase();
  const text = `${model.id} ${model.label} ${model.description ?? ""}`.toLowerCase();
  const quotaPool = inferQuotaPool(provider, model.id, "auto");
  const vendor = inferVendor(provider, model.id);
  const { version } = parseModelFamilyVersion(model.id);

  let scores: CapabilityScores;
  let tier: ModelTier;

  // 1) 알려진 주요 모델 계열 프로파일
  if (id.includes("claude-opus")) {
    scores = {
      coding: 97,
      reasoning: 96,
      fast: 42,
      everyday: 83,
      writing: 96,
      search: 86,
      vision: 94,
      computerUse: 92,
    };
    tier = "flagship";
  } else if (id.includes("claude-fable")) {
    // Fable은 최상위 추론력이지만 별도 주간 한도·높은 비용 때문에 일상/코딩 효율에서 Opus 5.6에 소폭 양보합니다.
    scores = {
      coding: 92,
      reasoning: 95,
      fast: 25,
      everyday: 70,
      writing: 93,
      search: 84,
      vision: 88,
      computerUse: 84,
    };
    tier = "flagship";
  } else if (id.includes("claude-sonnet")) {
    const isAntigravity3p = provider.toLowerCase() === "antigravity";
    scores = isAntigravity3p
      ? {
          coding: 82,
          reasoning: 80,
          fast: 74,
          everyday: 88,
          writing: 84,
          search: 78,
          vision: 82,
          computerUse: 82,
        }
      : {
          coding: 87,
          reasoning: 84,
          fast: 79,
          everyday: 96,
          writing: 88,
          search: 84,
          vision: 86,
          computerUse: 88,
        };
    tier = "balanced";
  } else if (id.includes("claude-haiku")) {
    scores = {
      coding: 65,
      reasoning: 62,
      fast: 98,
      everyday: 82,
      writing: 68,
      search: 68,
      vision: 70,
      computerUse: 72,
    };
    tier = "fast";
  } else if (id.includes("astra")) {
    scores = {
      coding: 96,
      reasoning: 95,
      fast: 48,
      everyday: 84,
      writing: 88,
      search: 85,
      vision: 86,
      computerUse: 88,
    };
    tier = "flagship";
  } else if (id.includes("sol")) {
    scores = {
      coding: 89,
      reasoning: 84,
      fast: 82,
      everyday: 95,
      writing: 82,
      search: 79,
      vision: 80,
      computerUse: 85,
    };
    tier = "balanced";
  } else if (id.includes("terra")) {
    scores = {
      coding: 80,
      reasoning: 78,
      fast: 82,
      everyday: 86,
      writing: 76,
      search: 74,
      vision: 95,
      computerUse: 96,
    };
    tier = "balanced";
  } else if (id.includes("luna")) {
    scores = {
      coding: 66,
      reasoning: 64,
      fast: 96,
      everyday: 82,
      writing: 68,
      search: 66,
      vision: 68,
      computerUse: 70,
    };
    tier = "fast";
  } else if (id.includes("neon")) {
    scores = {
      coding: 92,
      reasoning: 95,
      fast: 58,
      everyday: 85,
      writing: 86,
      search: 98,
      vision: 88,
      computerUse: 84,
    };
    tier = "flagship";
  } else if (id.includes("carbon")) {
    scores = {
      coding: 86,
      reasoning: 88,
      fast: 52,
      everyday: 84,
      writing: 92,
      search: 88,
      vision: 97,
      computerUse: 86,
    };
    tier = "flagship";
  } else if (id.includes("helium")) {
    scores = {
      coding: 70,
      reasoning: 68,
      fast: 95,
      everyday: 86,
      writing: 72,
      search: 76,
      vision: 78,
      computerUse: 78,
    };
    tier = "fast";
  } else if (id.includes("hydrogen")) {
    scores = {
      coding: 72,
      reasoning: 70,
      fast: 91,
      everyday: 84,
      writing: 72,
      search: 74,
      vision: 76,
      computerUse: 76,
    };
    tier = "fast";
  } else {
    // 2) 미래/신규/외부 프로바이더 모델을 위한 범용 휴리스틱
    scores = {
      coding: 72,
      reasoning: 72,
      fast: 72,
      everyday: 74,
      writing: 72,
      search: 70,
      vision: 70,
      computerUse: 70,
    };
    tier = "balanced";

    if (/\b(mini|flash|lite|nano|small|fast|quick|affordable|easier|simpler)\b/.test(text)) {
      scores.fast += 22;
      scores.everyday += 8;
      scores.coding -= 7;
      scores.reasoning -= 9;
      tier = "fast";
    }
    if (
      /\b(pro|ultra|max|large|flagship|most capable|most powerful|complex|frontier)\b/.test(text)
    ) {
      scores.coding += 16;
      scores.reasoning += 18;
      scores.writing += 12;
      scores.vision += 8;
      scores.fast -= 20;
      tier = "flagship";
    }
    if (/\b(coder|codex|code|coding|devstral|codestral)\b/.test(text)) {
      scores.coding += 12;
      scores.computerUse += 6;
    }
    if (/\b(vision|visual|multimodal|image|computer use|gui)\b/.test(text)) {
      scores.vision += 18;
      scores.computerUse += 14;
    }
    if (/\b(gemini|search|grounding|perplexity)\b/.test(text)) {
      scores.search += 14;
    }
    if (/\b(o3|o4|r1|reason|thinking)\b/.test(text)) {
      scores.reasoning += 15;
      scores.coding += 10;
      scores.fast -= 10;
      tier = "flagship";
    }
    if (/\b(everyday|go-to|balanced)\b/.test(text)) {
      scores.everyday += 14;
      scores.fast += 6;
    }
  }

  // 메타데이터 미세 보정(최신 세대, 1M 컨텍스트, 기본 추천 모델, 레거시 감점)
  const major = version[0] ?? 0;
  const minor = version[1] ?? 0;
  const versionBonus = Math.min(3, major * 0.25 + minor * 0.15);
  const thinkingIds = (model.thinkingOptions ?? []).map((opt) => opt.id);
  const hasDeepThinking = thinkingIds.includes("xhigh") || thinkingIds.includes("max");
  const hasLongContext = (model.contextWindowMaxTokens ?? 0) >= 1_000_000;
  const defaultBonus = model.isDefault ? 1.2 : 0;
  const legacyPenalty = isLegacy ? -14 : 0;

  const adjusted: CapabilityScores = {
    coding: clampScore(scores.coding + versionBonus * 0.5 + defaultBonus + legacyPenalty),
    reasoning: clampScore(
      scores.reasoning + versionBonus * 0.5 + (hasDeepThinking ? 1.2 : 0) + defaultBonus + legacyPenalty,
    ),
    fast: clampScore(scores.fast + legacyPenalty * 0.6),
    everyday: clampScore(scores.everyday + versionBonus * 0.4 + defaultBonus + legacyPenalty),
    writing: clampScore(
      scores.writing + (hasLongContext ? 1 : 0) + defaultBonus * 0.6 + legacyPenalty,
    ),
    search: clampScore(scores.search + (hasLongContext ? 1 : 0) + legacyPenalty),
    vision: clampScore(scores.vision + (hasLongContext ? 1 : 0) + legacyPenalty),
    computerUse: clampScore(scores.computerUse + legacyPenalty),
  };

  return {
    modelText: text,
    provider,
    providerLabel,
    model: model.id,
    label: model.label ?? model.id,
    modeId: resolveUnattendedModeId(provider, providerEntry.modes, providerEntry.defaultModeId),
    quotaPool,
    vendor,
    tier,
    legacy: isLegacy,
    isDefault: Boolean(model.isDefault),
    scores: adjusted,
    thinkingIds,
    defaultThinkingOptionId: model.defaultThinkingOptionId ?? undefined,
  };
}

/**
 * 프로바이더 스냅샷에서 사용 가능한 현재 모델만 추려 프로파일 목록을 만듭니다.
 * 동일 계열의 구버전·레거시 모델은 해당 프로바이더에 최신 모델이 있을 때 자동으로 걸러냅니다.
 */
function discoverEligibleModels(providers: readonly AutoRankProviderInput[]): {
  providerSummaries: AutoRankProviderSummary[];
  models: ProfiledModel[];
} {
  const providerSummaries: AutoRankProviderSummary[] = [];
  const models: ProfiledModel[] = [];

  for (const entry of providers) {
    const rawModels = entry.models ?? [];
    const ready = entry.enabled && entry.status === "ready";

    if (!ready || rawModels.length === 0) {
      providerSummaries.push({
        provider: entry.provider,
        label: entry.label ?? entry.provider,
        ready,
        eligibleModelCount: 0,
        totalModelCount: rawModels.length,
      });
      continue;
    }

    const selectable = rawModels.filter(
      (m) => m.id.trim() && m.isSelectable !== false && !isBlockedWorkerModel(entry.provider, m.id, m.label),
    );

    // 같은 프로바이더 내 동일 모델 계열의 최신 버전을 계산합니다.
    const latestVersionByFamily = new Map<string, number[]>();
    for (const m of selectable) {
      if (isExplicitLegacyModel(m)) {
        continue;
      }
      const { familyKey, version } = parseModelFamilyVersion(m.id);
      const prev = latestVersionByFamily.get(familyKey);
      if (!prev || compareVersions(version, prev) > 0) {
        latestVersionByFamily.set(familyKey, version);
      }
    }

    const selectableIds = new Set(selectable.map((m) => m.id.toLowerCase()));
    const currentModels: AutoRankModelInput[] = [];
    const legacyModels: AutoRankModelInput[] = [];

    for (const m of selectable) {
      const explicitLegacy = isExplicitLegacyModel(m);
      const isBracketDuplicate =
        /\[[^\]]+\]$/.test(m.id) &&
        selectableIds.has(m.id.toLowerCase().replace(/\[[^\]]+\]$/, ""));
      const { familyKey, version } = parseModelFamilyVersion(m.id);
      const latest = latestVersionByFamily.get(familyKey);
      const superseded = Boolean(latest && compareVersions(version, latest) < 0);

      if (explicitLegacy || isBracketDuplicate || superseded) {
        legacyModels.push(m);
      } else {
        currentModels.push(m);
      }
    }

    // 최신 모델이 1개도 없을 때만 레거시 모델을 예비로 허용합니다.
    const chosen = currentModels.length > 0 ? currentModels : legacyModels;
    const isFallbackLegacy = currentModels.length === 0;

    for (const m of chosen) {
      models.push(buildModelProfile(entry, m, isFallbackLegacy));
    }

    providerSummaries.push({
      provider: entry.provider,
      label: entry.label ?? entry.provider,
      ready: true,
      eligibleModelCount: chosen.length,
      totalModelCount: rawModels.length,
    });
  }

  return { providerSummaries, models };
}

function engineeringField(text: string) {
  if (/(?:\bpcb(?:a|s)?\b|kicad|easyeda|altium|gerber|회로|기판|schematic|circuit board)/i.test(text)) return "pcb";
  if (/(?:\bcad\b|freecad|openscad|autocad|solidworks|fusion\s*360|cadquery|기구\s*설계|기계\s*설계|캐드|\.step\b)/i.test(text)) return "cad";
}

/** 카테고리 ID 또는 이름·설명을 분석해 가장 적합한 작업 아키타입을 결정합니다. */
export function inferCategoryArchetype(category: AutoRankCategoryInput, fallback: "general" | "quick-edit" = "quick-edit"): ArchetypeSpec {
  const mappedId = CATEGORY_TO_ARCHETYPE[category.id];
  if (mappedId && ARCHETYPES[mappedId]) {
    return ARCHETYPES[mappedId]!;
  }

  const text = [
    category.id,
    category.label,
    category.group ?? "",
    category.description ?? "",
    ...(category.aliases ?? []),
  ]
    .join(" ")
    .toLowerCase();

  if (/(리뷰|검수|검토|보안|review|audit|security)/.test(text) && !/(이미지|그림|사진|시각|vision|3d|블렌더|blender|메시|모델링|영상|스프라이트)/.test(text)) {
    return ARCHETYPES["code-review"]!;
  }
  const field = engineeringField(text);
  if (field) return ARCHETYPES[field]!;
  if (/(ocr|스크린샷|캡처|글자 읽기|글자 인식|screenshot)/.test(text)) {
    return ARCHETYPES["vision-ocr"]!;
  }
  if (/(이미지 인식|이미지 분석|이미지 검수|시각|비전|vision|그림 분석|사진 분석)/.test(text)) {
    return ARCHETYPES["vision-review"]!;
  }
  if (/(3d|블렌더|blender|모델링|스프라이트|영상|애니메이션|동영상|video|mesh|fbx)/.test(text)) {
    return ARCHETYPES["visual-complex"]!;
  }
  if (/(이미지|그림|일러스트|comfyui|인페인트|업스케일|배경 제거|inpaint|upscale|\bimage\b)/.test(text)) {
    return ARCHETYPES["visual-create"]!;
  }
  if (/(버튜버|모션|립싱크|live2d|표정|리깅)/.test(text)) {
    return ARCHETYPES["motion-vtuber"]!;
  }
  if (/(심층|리서치|논문|비교 조사|deep.?research)/.test(text)) {
    return ARCHETYPES["deep-research"]!;
  }
  if (/(검색|사실 확인|인터넷|뉴스|웹(?!\s*화면)|\bsearch\b)/.test(text)) {
    return ARCHETYPES["web-search"]!;
  }
  if (/(번역|영작|영어|일본어|한국어|translat)/.test(text)) {
    return ARCHETYPES.translate!;
  }
  if (/(요약|간추|tldr|summar)/.test(text)) {
    return ARCHETYPES.summary!;
  }
  if (/(\bgit\b|깃|커밋|푸시|파일 정리|폴더|압축|빌드|테스트 실행|설치|로그 확인|cleanup|commit|push)/.test(text)) {
    return ARCHETYPES["chore-fast"]!;
  }
  if (/(엑셀|csv|json|통계|차트|데이터|excel|data|sql)/.test(text)) {
    return ARCHETYPES.spreadsheet!;
  }
  if (/(보고서|ppt|pdf|워드|슬라이드|발표|문서|report|slides|docs)/.test(text)) {
    return ARCHETYPES.documents!;
  }
  if (/(글쓰기|다듬기|대사|이메일|프롬프트|교정|카피|대본|writing|\bcopy|prompt)/.test(text)) {
    return ARCHETYPES.writing!;
  }
  if (/(\bui\b|웹 화면|프론트|css|html|디자인|frontend|홈페이지)/.test(text)) {
    return ARCHETYPES["ui-web"]!;
  }
  if (/(설계|기획|계획|아키텍처|버그|오류|에러|디버깅|원인|plan|debug|bug|error)/.test(text)) {
    return ARCHETYPES["planning-debug"]!;
  }
  if (/(코드|코딩|구현|개발|리팩터|유니티|unity|shader|lora|학습|api|script|code|dev)/.test(text)) {
    return ARCHETYPES.coding!;
  }
  if (category.requiresLocalGpu) {
    return ARCHETYPES["visual-complex"]!;
  }

  return ARCHETYPES[fallback]!;
}

/** 새 카테고리의 이름·설명으로 완료 전 확인 방식을 추정합니다. */
export function inferVerification(category: AutoRankCategoryInput): VerificationKind {
  switch (inferCategoryArchetype(category).id) {
    case "code-review":
      return "audit";
    case "web-search":
    case "deep-research":
      return "sources";
    case "coding":
      return "code";
    case "ui-web":
    case "pcb":
    case "cad":
    case "documents":
    case "visual-create":
    case "visual-complex":
    case "motion-vtuber":
      return "visual";
    default:
      return "none";
  }
}

const COOLDOWN_PENALTY = 22;

/**
 * 전략(균형/성능/절약)을 반영해 모델의 카테고리 적합 점수를 계산합니다.
 */
function scoreModelForArchetype(
  model: ProfiledModel,
  archetype: ArchetypeSpec,
  strategy: AutoRankStrategy,
  codingTopVendor?: string,
  unhealthyModels?: ReadonlySet<string>,
): number {
  let weightedSum = 0;
  let totalWeight = 0;

  for (const [dimKey, rawWeight] of Object.entries(archetype.weights)) {
    if (typeof rawWeight !== "number" || rawWeight <= 0) {
      continue;
    }
    const dim = dimKey as CapabilityDimension;
    let weight = rawWeight;
    if (strategy === "quality") {
      if (dim === "fast") {
        weight *= 0.25;
      } else if (dim === "coding" || dim === "reasoning" || dim === "vision" || dim === "writing") {
        weight *= 1.3;
      }
    } else if (strategy === "economy") {
      if (dim === "fast") {
        weight *= 1.75;
      } else if (dim === "everyday") {
        weight *= 1.35;
      } else {
        weight *= 0.7;
      }
    }
    weightedSum += model.scores[dim] * weight;
    totalWeight += weight;
  }

  let score = totalWeight > 0 ? weightedSum / totalWeight : model.scores.everyday;

  if (strategy === "economy") {
    score = score * 0.72 + model.scores.fast * 0.28;
  } else if (strategy === "quality") {
    const peak = Math.max(
      model.scores.coding,
      model.scores.reasoning,
      model.scores.vision,
      model.scores.search,
    );
    score = score * 0.8 + peak * 0.2;
  }

  if (archetype.id === "pcb" || archetype.id === "cad") {
    // 설계 작업에서 비슷한 점수라면 고성능 GPT를 우선하는 배정 정책입니다.
    if (model.vendor === "openai" && model.tier === "flagship") score += 4;
    if (engineeringField(model.modelText) === archetype.id) score += 10;
  }

  // 코드 검수처럼 교차 검토가 필요한 작업은 구현 1순위와 다른 회사 모델에 가산점을 줍니다.
  if (archetype.preferCrossVendorFromCoding && codingTopVendor && model.vendor !== codingTopVendor) {
    score += 7.5;
  }

  if (unhealthyModels?.has(`${model.provider}/${model.model}`.toLowerCase())) {
    score -= COOLDOWN_PENALTY;
  }

  return score;
}

const EFFORT_FALLBACK_ORDER: Record<EffortLevel, readonly string[]> = {
  low: ["low", "medium", "off", "high", "xhigh"],
  medium: ["medium", "low", "high", "xhigh"],
  high: ["high", "xhigh", "medium", "low"],
  xhigh: ["xhigh", "high", "medium", "low"],
};

function resolveThinkingOption(
  model: ProfiledModel,
  archetype: ArchetypeSpec,
  strategy: AutoRankStrategy,
): string | undefined {
  if (model.thinkingIds.length === 0) {
    return undefined;
  }

  let target: EffortLevel = archetype.effort;
  if (archetype.boostFastEffort && model.tier === "fast" && target === "medium") {
    target = "high";
  }
  if (strategy === "quality") {
    if (target === "medium") target = "high";
    else if (target === "high" && model.thinkingIds.includes("xhigh")) target = "xhigh";
  } else if (strategy === "economy") {
    if (target === "xhigh") target = "high";
    else if (target === "high") target = "medium";
    else if (target === "medium" && model.tier === "fast") target = "low";
  }

  // Claude 모델은 high가 비용·품질 균형이 가장 뛰어나 xhigh 대신 high로 고정합니다.
  if (model.provider.toLowerCase() === "claude" && target === "xhigh") {
    target = "high";
  }

  const order = EFFORT_FALLBACK_ORDER[target];
  for (const optionId of order) {
    if (model.thinkingIds.includes(optionId)) {
      return optionId;
    }
  }

  if (
    model.defaultThinkingOptionId &&
    model.thinkingIds.includes(model.defaultThinkingOptionId)
  ) {
    return model.defaultThinkingOptionId;
  }

  return model.thinkingIds[0];
}

function candidatesEqual(
  prev: readonly OrchestratorCandidate[] | undefined,
  next: readonly OrchestratorCandidate[],
): boolean {
  if (!prev || prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.provider !== b.provider ||
      a.model !== b.model ||
      a.modeId !== b.modeId ||
      (a.thinkingOptionId ?? "") !== (b.thinkingOptionId ?? "") ||
      inferQuotaPool(a.provider, a.model, a.quotaPool) !==
        inferQuotaPool(b.provider, b.model, b.quotaPool)
    ) {
      return false;
    }
  }
  return true;
}

function shortPoolName(pool: ResolvedQuotaPool): string {
  switch (pool) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "gemini":
      return "Gemini";
    case "antigravity-3p":
      return "Antigravity 3P";
    default:
      return "기타";
  }
}

/** 저장된 순위를 수정하지 않고 현재 목록의 미등록 모델을 지갑별로 한 개씩 보충합니다. */
export function getAutoFallbacks(
  providers: readonly AutoRankProviderInput[],
  categories: readonly OrchestratorCategory[],
): Record<string, OrchestratorCandidate[]> {
  const targets = categories.filter((c) => c.candidates.length > 0 && usesAutoFallbacks(c));
  if (!targets.length || !providers.length) return {};
  // 생성 거부 때마다 후보군이 계속 늘지 않도록 일시적인 실패·한도는 배정 단계에서만 검사합니다.
  const result = recommendCategoryRankings({ providers, categories: targets, fallbacksOnly: true });
  return Object.fromEntries(result.recommendations.map((r) => [r.categoryId, r.candidates]));
}

const modelKey = (c: Pick<OrchestratorCandidate, "provider" | "model">) =>
  `${c.provider.trim()}/${c.model.trim()}`.toLowerCase();

// 미분류 작업에서만 모델 설명과 공통인 전문 용어를 비교합니다. 원문은 서버에 저장하지 않습니다.
function domainTerms(text: string) {
  const words = text.toLowerCase().match(/[a-z][a-z0-9]{3,}|[가-힣]{2,}/g) ?? [];
  return new Set(words.filter((word) =>
    !/^(automatic|auto|model|task|with|from|that|this|your|work|tool|작업|수행|모델|자동|전문|요청|분석|처리|지원|최신)$/.test(word)));
}

/**
 * 현재 Paseo에 설치·준비된 프로바이더와 모델 목록을 분석해 카테고리별 최적 모델 순위를 자동 추천합니다.
 *
 * 핵심 원칙:
 * 1. 실제로 status === "ready"이고 enabled인 프로바이더의 현재 세대 모델만 사용합니다.
 * 2. 1·2·3순위는 가능한 한 서로 다른 한도 지갑(quotaPool)에 분산해 한도 소진 시 자동 폴백이 끊기지 않게 합니다.
 * 3. 작업 성격(고속 단순 작업 / 코딩 / 설계·디버깅 / 웹 검색 / 비전·OCR / 교차 코드 검수 등)에 맞춰 모델과 사고 수준을 고릅니다.
 */
export function recommendCategoryRankings(input: {
  providers: readonly AutoRankProviderInput[];
  categories: readonly AutoRankCategoryInput[];
  strategy?: AutoRankStrategy;
  maxCandidates?: number;
  fallbacksOnly?: boolean;
  unhealthyModels?: ReadonlySet<string>;
  generatedAt?: string;
  taskText?: string;
}): AutoRankResult {
  const strategy: AutoRankStrategy = input.strategy ?? "balanced";
  const maxCandidates = Math.max(1, Math.min(6, input.maxCandidates ?? 3));
  const generatedAt = input.generatedAt ?? new Date().toISOString();

  const { providerSummaries, models } = discoverEligibleModels(input.providers);
  const terms = input.taskText ? domainTerms(input.taskText) : undefined;
  const distinctPools = new Set(models.map((m) => quotaKey(m.quotaPool, m.provider)));

  // 교차 코드 검수(code-review) 다양성을 위해 코딩 1순위 벤더를 먼저 파악합니다.
  const codingArchetype = ARCHETYPES.coding!;
  const sortedForCoding = [...models].sort((a, b) => {
    const diff =
      scoreModelForArchetype(b, codingArchetype, strategy, undefined, input.unhealthyModels) -
      scoreModelForArchetype(a, codingArchetype, strategy, undefined, input.unhealthyModels);
    if (Math.abs(diff) > 0.001) return diff;
    return `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`);
  });
  const codingTopVendor = sortedForCoding[0]?.vendor;

  const recommendations: AutoRankCategoryResult[] = input.categories.map((category) => {
    const archetype = inferCategoryArchetype(category);
    const ranked = [...models]
      .map((model) => ({
        model,
        score: scoreModelForArchetype(
          model,
          archetype,
          strategy,
          codingTopVendor,
          input.unhealthyModels,
        ) + (terms && archetype.id === "general"
          ? Math.min(18, [...domainTerms(model.modelText)].filter((word) => terms.has(word)).length * 9)
          : 0),
      }))
      .sort((a, b) => {
        if (Math.abs(b.score - a.score) > 0.001) {
          return b.score - a.score;
        }
        if (a.model.legacy !== b.model.legacy) {
          return a.model.legacy ? 1 : -1;
        }
        if (a.model.isDefault !== b.model.isDefault) {
          return a.model.isDefault ? -1 : 1;
        }
        return `${a.model.provider}/${a.model.model}`.localeCompare(
          `${b.model.provider}/${b.model.model}`,
        );
      });

    const picked: ProfiledModel[] = [];
    const usedPools = new Set<string>();
    const saved = input.fallbacksOnly ? category.candidates ?? [] : [];
    const usedKeys = new Set(saved.map(modelKey));

    // 1차 패스: 서로 다른 한도 지갑(quotaPool)에서 최고 점수 모델을 1개씩 뽑아 분산 배치합니다.
    for (const item of ranked) {
      if (!input.fallbacksOnly && picked.length >= maxCandidates) {
        break;
      }
      const pool = quotaKey(item.model.quotaPool, item.model.provider);
      const key = modelKey(item.model);
      if (usedPools.has(pool) || usedKeys.has(key) || (input.fallbacksOnly && item.model.legacy)) {
        continue;
      }
      usedPools.add(pool);
      usedKeys.add(key);
      picked.push(item.model);
    }

    // 2차 패스: 사용 가능한 지갑이 부족(예: 단일 프로바이더만 활성)할 때 같은 지갑 내 예비 모델로 채웁니다.
    if (!input.fallbacksOnly && picked.length < maxCandidates) {
      for (const item of ranked) {
        if (picked.length >= maxCandidates) {
          break;
        }
        const key = modelKey(item.model);
        if (usedKeys.has(key)) {
          continue;
        }
        usedKeys.add(key);
        picked.push(item.model);
      }
    }

    const candidates: OrchestratorCandidate[] = picked.map((model) => ({
      provider: model.provider,
      model: model.model,
      modeId: model.modeId,
      thinkingOptionId: resolveThinkingOption(model, archetype, strategy),
      quotaPool: model.quotaPool,
    }));

    const uniquePoolsInPick = usedPools.size;
    const summaryChain = picked
      .map((m, idx) => `${idx + 1}순위 ${m.label}(${m.quotaPool === "other" ? m.providerLabel : shortPoolName(m.quotaPool)})`)
      .join(" → ");
    const reason =
      picked.length > 0
        ? `${archetype.label}: ${summaryChain}${uniquePoolsInPick >= 2 ? ` · ${uniquePoolsInPick}개 지갑 분산` : ""}`
        : "현재 준비된 프로바이더에서 추천할 수 있는 모델을 찾지 못했습니다.";

    return {
      categoryId: category.id,
      categoryLabel: category.label,
      archetype: archetype.id,
      candidates,
      reason,
      changed: !candidatesEqual(category.candidates, candidates),
    };
  });

  return {
    strategy,
    generatedAt,
    detectedProviders: providerSummaries,
    eligibleModelCount: models.length,
    distinctPoolCount: distinctPools.size,
    recommendations,
  };
}
