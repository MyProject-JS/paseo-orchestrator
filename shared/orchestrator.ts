import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Paseo SDK의 실제 프로바이더 상태 타입.
 * CLI나 list_providers는 화면 표시용으로 "available"을 쓰지만 SDK 스냅샷은 "ready"를 반환합니다.
 */
export type SdkProviderStatus = "ready" | "loading" | "error" | "unavailable";

/**
 * 쿼터 풀(한도 지갑) 구분자.
 * "auto"는 provider/model 접두사로 자동 추정합니다.
 */
export const quotaPoolSchema = z.enum([
  "auto",
  "gemini",
  "antigravity-3p",
  "claude",
  "codex",
  "other",
]);
export type QuotaPool = z.infer<typeof quotaPoolSchema>;

/** 실제 판정에 사용되는 확정 쿼터 풀 타입("auto" 제외). */
export type ResolvedQuotaPool = Exclude<QuotaPool, "auto">;

/** 단일 모델 후보 설정 스키마. */
export const candidateSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  modeId: z.string().min(1),
  thinkingOptionId: z.string().optional(),
  quotaPool: quotaPoolSchema.default("auto"),
});
export type OrchestratorCandidate = z.infer<typeof candidateSchema>;

/** 배정과 화면에서 같은 번호를 사용합니다. 자동 후보는 저장 순위를 건드리지 않습니다. */
export function rankCandidates(
  saved: readonly OrchestratorCandidate[],
  automatic: readonly OrchestratorCandidate[] = [],
) {
  return saved.concat(automatic).map((raw, index) => {
    const candidate = { ...raw, provider: raw.provider.trim(), model: raw.model.trim() };
    return {
      candidate,
      rank: index + 1,
      automatic: index >= saved.length,
      providerModel: `${candidate.provider}/${candidate.model}`,
    };
  });
}

/**
 * 메인 에이전트의 위임 방식.
 * - "active": 메인 모델이 요청마다 직접 할 일과 맡길 일을 스스로 판단합니다.
 * - "manual": 메인 모델이 위임하기로 했을 때만 순위표대로 배정합니다.
 */
export const delegationModeSchema = z.enum(["active", "manual"]);
export type DelegationMode = z.infer<typeof delegationModeSchema>;

/** 워커가 완료 전에 결과를 확인하는 방식. "audit"은 파일을 고치지 않고 근거만 보고합니다. */
export const verificationSchema = z.enum(["none", "code", "visual", "sources", "audit"]);
export type VerificationKind = z.infer<typeof verificationSchema>;

/** 작업 카테고리 및 우선순위 후보 목록 스키마. */
export const categorySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  // 설정 화면에서 묶어 보여줄 분류 이름(빈 값이면 "직접 추가한 작업"으로 표시)
  group: z.string().default(""),
  description: z.string().default(""),
  // 설명문 오탐 없이 정확히 찾기 위한 한/영 별칭 목록
  aliases: z.array(z.string()).default([]),
  // 로컬 GPU(RTX 4070 12GB) VRAM을 사용하는 작업 여부(방송용 LLM 보호용)
  requiresLocalGpu: z.boolean().default(false),
  // 호스트 전체 동시 실행 허용 워커 수(null이면 제한 없음)
  maxConcurrent: z.number().int().min(1).max(10).nullable().default(null),
  // 워커 세션에 붙일 MCP 서버 이름(실행 정보는 호스트의 하네스 설정에서 읽음)
  toolServers: z.array(z.string().min(1)).default([]),
  verification: verificationSchema.default("none"),
  // 결과물을 만든 모델과 다른 회사 모델을 먼저 배정할지 여부
  crossVendorReview: z.boolean().default(false),
  // 기존 사용자 지정 순위는 명시적으로 켰을 때만 다른 모델을 허용합니다.
  autoFallbacks: z.boolean().optional(),
  candidates: z.array(candidateSchema).default([]),
});
export type OrchestratorCategory = z.infer<typeof categorySchema>;

/** 프로바이더별 기본 무인 자동 승인 권한 모드를 반환합니다. */
export function getUnattendedModeId(provider: string): string {
  const normalized = provider.toLowerCase();
  if (normalized === "claude") {
    return "bypassPermissions";
  }
  if (normalized === "antigravity" || normalized === "codex") {
    return "full-access";
  }
  return "auto";
}

/**
 * 프로바이더가 실제 제공하는 모드 목록에서 무인 자동 승인 권한 모드를 선택합니다.
 * SDK의 isUnattended 플래그를 최우선으로 사용하고, 없으면 프로바이더 기본값을 사용합니다.
 */
export function resolveUnattendedModeId(
  provider: string,
  modes?: ReadonlyArray<{ id: string; isUnattended?: boolean }>,
  defaultModeId?: string | null,
): string {
  if (modes && modes.length > 0) {
    const unattended = modes.find((mode) => mode.isUnattended === true);
    if (unattended) {
      return unattended.id;
    }
    const preferred = getUnattendedModeId(provider);
    if (modes.some((mode) => mode.id === preferred)) {
      return preferred;
    }
    if (defaultModeId && modes.some((mode) => mode.id === defaultModeId)) {
      return defaultModeId;
    }
    return modes[0]!.id;
  }
  return getUnattendedModeId(provider);
}

// 프리셋 작성용 단축 함수: 모델이 정해지면 무인 권한 모드와 한도 지갑도 함께 정해집니다.
const claude = (model: string, thinkingOptionId: string): OrchestratorCandidate => ({
  provider: "claude",
  model,
  modeId: getUnattendedModeId("claude"),
  thinkingOptionId,
  quotaPool: "claude",
});
const gemini = (model: string, thinkingOptionId: string): OrchestratorCandidate => ({
  provider: "antigravity",
  model,
  modeId: getUnattendedModeId("antigravity"),
  thinkingOptionId,
  quotaPool: "gemini",
});
const codex = (model: string, thinkingOptionId: string): OrchestratorCandidate => ({
  provider: "codex",
  model,
  modeId: getUnattendedModeId("codex"),
  thinkingOptionId,
  quotaPool: "codex",
});
// Antigravity의 Claude 지갑. 같은 지갑의 claude-opus-5-5는 2026-12-26 실행 3회가 모두 실패해 쓰지 않습니다.
const sonnet55 = (thinkingOptionId: string): OrchestratorCandidate => ({
  provider: "antigravity",
  model: "claude-sonnet-5-5",
  modeId: getUnattendedModeId("antigravity"),
  thinkingOptionId,
  quotaPool: "antigravity-3p",
});

const preset = (input: {
  group: string;
  id: string;
  label: string;
  description: string;
  aliases: string[];
  gpu?: boolean;
  tools?: string[];
  verify?: VerificationKind;
  crossVendor?: boolean;
  candidates: OrchestratorCandidate[];
}): OrchestratorCategory => ({
  id: input.id,
  label: input.label,
  group: input.group,
  description: input.description,
  aliases: input.aliases,
  requiresLocalGpu: input.gpu ?? false,
  maxConcurrent: input.gpu ? 1 : null,
  toolServers: input.tools ?? [],
  verification: input.verify ?? "none",
  crossVendorReview: input.crossVendor ?? false,
  candidates: input.candidates,
});

const SMALL = "사소한 작업";
const WRITING = "글·문서";
const RESEARCH = "조사";
const DEV = "개발";
const VISUAL = "이미지·영상·3D";

/**
 * v6~v7 기본 순위. 이전 설정에서 사용자가 바꾼 순위를 식별할 때에도 사용합니다.
 *
 * 순위 원칙(2026-12-28 웹 검색·동일 high 벤치마크·antigravity.google/docs/models.md 반영)
 * - 모든 모델 권한 모드는 무인 실행 모드(Claude: bypassPermissions, Antigravity: full-access)로 통일합니다.
 * - 1순위와 2순위는 항상 다른 한도 지갑에 둡니다. 3순위는 남은 지갑의 예비입니다.
 * - Opus 5.6(high 기준 AA Intelligence 61 / Terminal-Bench 4.1 67.7% / FrontierCode-AA 2.0 53.2% / $2.20):
 *   설계·기획, 기능 구현, 버그 분석, UI, Unity, 이미지·영상·3D, 글쓰기 1순위 및 심층 조사 2순위.
 * - Fable 5.2(high 기준 58 / 60.1% / 49.1% / $11.00): 기본 자동 순위에서는 Opus 5.6(high)에 자리를 넘기고
 *   Paseo 프로필(Claude Fable 5.2)로 유지합니다(max에서는 AA-Briefcase 소폭 우위).
 * - Sonnet 5.6(고속·고효율 업무/문서): 간단한 수정, 번역, 문서·엑셀, 코드 탐색, 캡처·OCR 1순위.
 * - Haiku 5.5(초고속·최소 비용): Git 올리기, 파일 정리, 명령 실행·확인, 요약 2순위.
 * - Gemini 4 Neon(Google Search 그라운딩·최저 환각·xhigh): 웹 검색, 심층 조사, 코드 검수(교차 검토) 1순위 및 개발 2순위.
 * - Gemini 4 Carbon(네이티브 멀티모달 1M 컨텍스트·프론티어 합성): 이미지·영상·3D 2순위 및 글·문서 3순위.
 * - Gemini Helium(고속 서브에이전트 실행기): Git 올리기, 파일 정리, 명령 실행·확인, 요약 1순위. 메인 모델과
 *   다른 지갑을 써서 Claude 한도를 아낍니다. 간단한 수정·코드 탐색·캡처 읽기는 2순위.
 * - GPT-6.3 Astra(Codex 지갑): 기능 구현·버그 잡기·코드 검수의 3순위 예비.
 * - 별칭은 카테고리끼리 겹치면 안 됩니다(겹치면 "모호함"으로 거부됨, tests에서 검사).
 * - 설명에 "이미지"가 들어가면 워커 지시문에 이미지 작업 원칙이 붙습니다(server/resolve.ts).
 */
const V6_CATEGORIES: OrchestratorCategory[] = [
  // ── 사소한 작업: 빠르고 한도를 거의 안 쓰는 모델
  preset({
    group: SMALL,
    id: "git",
    label: "Git 올리기",
    description: "커밋, 푸시, 브랜치, PR 만들기",
    aliases: ["깃", "깃허브", "깃 올리기", "커밋", "푸시", "브랜치", "PR", "github", "commit", "push", "git commit", "git push"],
    candidates: [gemini("gemini-helium", "medium"), claude("claude-haiku-5-5", "medium"), sonnet55("low")],
  }),
  preset({
    group: SMALL,
    id: "file-ops",
    label: "파일 정리",
    description: "파일·폴더 이름 바꾸기, 옮기기, 복사, 압축, 형식 변환",
    aliases: ["폴더 정리", "파일 이동", "파일 이름 변경", "파일 변환", "압축", "files", "cleanup"],
    candidates: [gemini("gemini-helium", "medium"), claude("claude-haiku-5-5", "medium"), sonnet55("low")],
  }),
  preset({
    group: SMALL,
    id: "run-check",
    label: "명령 실행·확인",
    description: "빌드·테스트 돌리기, 프로그램 설치, 로그·버전·실행 상태 확인",
    aliases: ["명령 실행", "빌드", "테스트 실행", "설치", "로그 확인", "상태 확인", "build", "install", "run tests"],
    candidates: [gemini("gemini-helium", "medium"), claude("claude-haiku-5-5", "medium"), sonnet55("low")],
  }),
  preset({
    group: SMALL,
    id: "quick-edit",
    label: "간단한 수정",
    description: "오타, 설정값, 문구, 한두 줄짜리 코드 고치기",
    aliases: ["간단 수정", "오타 수정", "설정 변경", "문구 수정", "한 줄 수정", "typo", "small fix", "config"],
    verify: "code",
    candidates: [claude("claude-sonnet-5-6", "medium"), gemini("gemini-helium", "high"), sonnet55("medium")],
  }),
  preset({
    group: SMALL,
    id: "summary",
    label: "요약",
    description: "긴 글, 로그, 대화 내용을 짧게 간추리기",
    aliases: ["요약 정리", "내용 정리", "로그 요약", "대화 요약", "summarize", "tldr"],
    candidates: [gemini("gemini-helium", "medium"), claude("claude-haiku-5-5", "high"), sonnet55("low")],
  }),
  preset({
    group: SMALL,
    id: "translate",
    label: "번역",
    description: "한국어·영어·일본어 등 다른 언어로 옮기기",
    aliases: ["영어 번역", "한글 번역", "일본어 번역", "영작", "translation"],
    candidates: [claude("claude-sonnet-5-6", "medium"), gemini("gemini-4-neon", "medium"), sonnet55("medium")],
  }),

  // ── 글·문서: 창작·설득 글은 Opus 5.6, 보고서·엑셀은 고속 Sonnet 5.6, 3순위는 멀티모달 합성 강자 Carbon.
  preset({
    group: WRITING,
    id: "writing",
    label: "글쓰기·다듬기",
    description: "소개글, 대사, 이메일 쓰기와 문장 다듬기",
    aliases: ["글쓰기", "글 다듬기", "문장 다듬기", "교정", "이메일", "대본", "copywriting", "proofread"],
    candidates: [claude("claude-opus-5-6", "medium"), sonnet55("high"), gemini("gemini-4-carbon", "high")],
  }),
  preset({
    group: WRITING,
    id: "documents",
    label: "문서·발표자료",
    description: "보고서, PPT, PDF, 워드, HTML 문서 만들기",
    aliases: ["문서", "문서 작성", "보고서", "발표자료", "포트폴리오", "PPT", "PDF", "워드", "슬라이드", "docs", "slides", "report"],
    verify: "visual",
    candidates: [claude("claude-sonnet-5-6", "high"), sonnet55("high"), gemini("gemini-4-carbon", "high")],
  }),
  preset({
    group: WRITING,
    id: "spreadsheet",
    label: "엑셀·데이터 정리",
    description: "엑셀, CSV·JSON 변환, 표 만들기, 통계와 차트",
    aliases: ["엑셀", "데이터 정리", "데이터 분석", "표 정리", "통계", "차트", "excel", "csv", "data"],
    candidates: [claude("claude-sonnet-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  }),

  // ── 조사: 네온(Google Search 그라운딩·최저 환각) 1순위, 심층 조사 2순위는 Opus 5.6(high).
  preset({
    group: RESEARCH,
    id: "search",
    label: "웹 검색",
    description: "사실 확인, 사용법·최신 소식 빠르게 찾기",
    aliases: ["검색", "인터넷 검색", "자료 검색", "사실 확인", "web search", "web-search", "websearch"],
    verify: "sources",
    candidates: [gemini("gemini-4-neon", "high"), claude("claude-sonnet-5-6", "medium"), sonnet55("medium")],
  }),
  preset({
    group: RESEARCH,
    id: "research",
    label: "심층 조사",
    description: "여러 출처를 비교하는 기술·도구 조사, 보고서용 자료 모으기",
    aliases: ["조사", "리서치", "자료 조사", "비교 조사", "논문 조사", "deep research", "deep-research"],
    verify: "sources",
    candidates: [gemini("gemini-4-neon", "xhigh"), claude("claude-opus-5-6", "high"), sonnet55("high")],
  }),
  preset({
    group: RESEARCH,
    id: "code-explore",
    label: "코드·파일 찾기",
    description: "어디에 있는지 찾기, 폴더·코드 구조 파악(고치지 않음)",
    aliases: ["탐색", "코드 탐색", "코드 검색", "파일 찾기", "구조 파악", "explore", "codebase"],
    verify: "audit",
    candidates: [claude("claude-sonnet-5-6", "medium"), gemini("gemini-helium", "high"), sonnet55("medium")],
  }),

  // ── 개발: 설계·구현·버그·UI·Unity·AI설치는 Opus 5.6(high), 교차 검수는 Neon xhigh.
  preset({
    group: DEV,
    id: "planning",
    label: "설계·기획",
    description: "만들기 전에 구조와 순서 정하기, 방법 비교",
    aliases: ["설계", "기획", "계획", "구조 설계", "plan", "architecture"],
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "xhigh"), sonnet55("high")],
  }),
  preset({
    group: DEV,
    id: "coding",
    label: "기능 구현",
    description: "새 기능 만들기, 여러 파일 고치기, 리팩터링, 테스트 작성",
    aliases: ["코딩", "코드", "구현", "개발", "코드 구현", "코드 작성", "코드 수정", "리팩터링", "테스트 작성", "code", "dev", "implement", "refactor"],
    verify: "code",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), codex("gpt-6.3-astra", "high"), sonnet55("high")],
  }),
  preset({
    group: DEV,
    id: "debug",
    label: "버그 잡기",
    description: "오류 원인 찾기, 재현하기, 고치기",
    aliases: ["버그", "버그 수정", "오류", "오류 수정", "에러", "원인 분석", "디버깅", "bug", "bugfix", "error", "debugging"],
    verify: "code",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "xhigh"), codex("gpt-6.3-astra", "high"), sonnet55("high")],
  }),
  // 구현 1순위가 Opus이므로, 검수는 다른 회사 모델인 네온 xhigh를 1순위로 두어 서로 다른 눈으로 봅니다.
  preset({
    group: DEV,
    id: "code-review",
    label: "코드 검수",
    description: "만든 코드를 다른 눈으로 검토, 보안 점검(고치지 않음)",
    aliases: ["검수", "리뷰", "코드 리뷰", "검토", "보안 점검", "review", "audit", "security"],
    verify: "audit",
    crossVendor: true,
    candidates: [gemini("gemini-4-neon", "xhigh"), claude("claude-opus-5-6", "high"), codex("gpt-6.3-astra", "high"), sonnet55("high")],
  }),
  preset({
    group: DEV,
    id: "ui-web",
    label: "UI·웹 화면",
    description: "화면 디자인, HTML·CSS, 버튼과 배치 만들기·고치기",
    aliases: ["UI", "웹 화면", "화면 디자인", "프론트엔드", "홈페이지", "frontend", "html", "css"],
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  }),
  preset({
    group: DEV,
    id: "unity",
    label: "Unity 게임 개발",
    description: "C# 스크립트, 씬·프리팹, 셰이더, 에디터 작업",
    aliases: ["유니티", "게임", "게임 개발", "셰이더", "game", "shader", "c#"],
    verify: "code",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  }),
  preset({
    group: DEV,
    id: "ai-setup",
    label: "AI 모델 설치·학습",
    description: "로컬 AI 모델 설치, LoRA 학습, ComfyUI 구성",
    aliases: ["모델 설치", "로컬 모델", "로라", "LoRA", "LoRA 학습", "모델 학습", "파인튜닝", "training", "fine-tuning"],
    gpu: true,
    verify: "code",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  }),

  // ── 이미지·영상·3D: 공간·비전 특화 Opus 5.6 1순위, 네이티브 멀티모달 프론티어 Gemini 4 Carbon 2순위.
  preset({
    group: VISUAL,
    id: "image-vision",
    label: "이미지 인식·검수",
    description: "이미지 품질 검수, 전후 비교, 캐릭터·구도 분석",
    aliases: [
      "이미지 인식",
      "이미지 분석",
      "이미지 검수",
      "이미지 리뷰",
      "시각 검수",
      "그림 분석",
      "그림 검수",
      "일러스트 검수",
      "일러스트 분석",
      "사진 분석",
      "비전",
      "vision",
      "image-analysis",
    ],
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-carbon", "high"), sonnet55("medium")],
  }),
  preset({
    group: VISUAL,
    id: "image-read",
    label: "캡처·글자 읽기",
    description: "스크린샷이나 이미지 속 글자, 오류 창, 표 읽기(OCR)",
    aliases: ["캡처", "캡처 읽기", "스크린샷", "스크린샷 분석", "글자 읽기", "글자 인식", "OCR", "screenshot"],
    candidates: [claude("claude-sonnet-5-6", "medium"), gemini("gemini-helium", "high"), sonnet55("medium")],
  }),
  preset({
    group: VISUAL,
    id: "image-edit",
    label: "이미지 수정",
    description: "있는 이미지 고치기: 부분 다시 그리기, 배경 제거, 보정, 확대",
    aliases: ["이미지 편집", "이미지 보정", "그림 수정", "배경 제거", "인페인트", "업스케일", "inpaint", "upscale"],
    gpu: true,
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "medium"), gemini("gemini-4-carbon", "high"), sonnet55("medium")],
  }),
  preset({
    group: VISUAL,
    id: "image-generate",
    label: "이미지 생성",
    description: "새 이미지 만들기: 일러스트, 캐릭터 시트, ComfyUI 실행",
    aliases: ["이미지 만들기", "그림 생성", "그림 그리기", "일러스트 생성", "캐릭터 시트", "comfyui", "image-generation"],
    gpu: true,
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "medium"), gemini("gemini-4-carbon", "high"), sonnet55("medium")],
  }),
  preset({
    group: VISUAL,
    id: "prompt",
    label: "프롬프트 작성",
    description: "그림 AI와 챗봇에 넣을 프롬프트 쓰기·다듬기",
    aliases: ["프롬프트", "프롬프트 다듬기", "시스템 프롬프트", "system prompt", "prompt-writing"],
    candidates: [claude("claude-opus-5-6", "medium"), gemini("gemini-4-neon", "high"), sonnet55("medium")],
  }),
  preset({
    group: VISUAL,
    id: "animation",
    label: "스프라이트·영상",
    description: "걷기·달리기 스프라이트, 움직이는 이미지(GIF), 짧은 영상 만들기",
    aliases: ["스프라이트", "애니메이션", "영상", "영상 제작", "동영상", "움짤", "GIF", "sprite", "video"],
    gpu: true,
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-carbon", "high"), sonnet55("high")],
  }),
  preset({
    group: VISUAL,
    id: "vtuber",
    label: "버튜버·캐릭터 모션",
    description: "표정, 입 모양, 눈·몸 움직임, 방송용 효과",
    aliases: ["버튜버", "캐릭터 모션", "모션", "표정", "입 모양", "립싱크", "캐릭터 리깅", "live2d", "motion"],
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  }),
  preset({
    group: VISUAL,
    id: "blender-3d",
    label: "3D 모델링",
    description: "참고 이미지로 Blender 모델 만들기, 텍스처, 3D 리깅, 파일 변환",
    aliases: ["3D", "3D 모델", "3D 리깅", "블렌더", "모델링", "텍스처", "메시", "blender", "fbx", "mesh"],
    gpu: true,
    tools: ["blender"],
    verify: "visual",
    candidates: [claude("claude-opus-5-6", "high"), gemini("gemini-4-carbon", "high"), sonnet55("high")],
  }),
];

/** 기존 공급자 간 순서는 유지하고, 모든 기본 작업에 Codex 지갑을 포함합니다. */
export const DEFAULT_CATEGORIES: OrchestratorCategory[] = V6_CATEGORIES.map((category) => {
  const { id, candidates } = category;
  if (candidates.some((c) => c.provider === "codex")) return category;
  const fast = ["git", "file-ops", "run-check", "summary"].includes(id);
  const visual = ["image-vision", "image-read", "image-edit", "image-generate", "animation", "blender-3d"].includes(id);
  const general = ["quick-edit", "code-explore", "translate", "documents", "search"].includes(id);
  const model = fast ? "gpt-6-luna" : visual ? "gpt-6.1-terra" : general ? "gpt-6.2-sol" : "gpt-6.3-astra";
  const first = ["quick-edit", "code-explore", "image-read"].includes(id);
  const ranked = [...candidates];
  ranked.splice(first ? 0 : 2, 0, codex(model, fast ? "low" : first ? "medium" : "high"));
  return { ...category, candidates: ranked };
});

/** 호스트 전역에 영구 저장되는 오케스트레이터 설정 문서 스키마. */
export const orchestratorSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  // 안전을 위해 기본값은 OFF(사용자가 켠 워크스페이스에서만 동작)
  applyToAllWorkspaces: z.boolean().default(false),
  // 안전을 위해 기본값은 비워 두고, 채팅창 위 '오케스트라' 버튼으로 원하는 워크스페이스만 ON
  enabledWorkspaceIds: z.array(z.string()).default([]),
  delegationMode: delegationModeSchema.default("active"),
  // 연속으로 실패한 모델을 잠시 쉬게 하고 다음 순위를 쓰는 기능
  autoCircuitBreaker: z.boolean().default(true),
  autoFallbacks: z.boolean().default(true),
  // 세션(5시간) / 주간 잔여 한도 임계치(%)
  minSessionRemainingPct: z.number().min(0).max(95).default(10),
  minWeeklyRemainingPct: z.number().min(0).max(95).default(10),
  categories: z.array(categorySchema).default(DEFAULT_CATEGORIES),
});
export type OrchestratorSettingsValues = z.infer<typeof orchestratorSettingsSchema>;

const chainKey = (candidates: readonly OrchestratorCandidate[]): string =>
  candidates
    .map((c) =>
      [c.provider, c.model, c.modeId, c.thinkingOptionId ?? "", inferQuotaPool(c.provider, c.model, c.quotaPool)].join("/"),
    )
    .join(" ");

export function usesAutoFallbacks(category: OrchestratorCategory): boolean {
  if (category.autoFallbacks !== undefined) return category.autoFallbacks;
  const preset = DEFAULT_CATEGORIES.find((c) => c.id === category.id);
  return !!preset && chainKey(preset.candidates) === chainKey(category.candidates);
}

/** v5에서 v6로 바뀐 작업의 이전 기본 순위. */
const V5_CHAINS: Readonly<Record<string, OrchestratorCandidate[]>> = {
  git: [claude("claude-haiku-5-5", "medium"), gemini("gemini-helium", "medium"), sonnet55("low")],
  "file-ops": [claude("claude-haiku-5-5", "medium"), gemini("gemini-helium", "medium"), sonnet55("low")],
  "run-check": [claude("claude-haiku-5-5", "medium"), gemini("gemini-helium", "medium"), sonnet55("low")],
  summary: [claude("claude-haiku-5-5", "high"), gemini("gemini-helium", "medium"), sonnet55("low")],
  coding: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "high"), sonnet55("high")],
  debug: [claude("claude-opus-5-6", "high"), gemini("gemini-4-neon", "xhigh"), sonnet55("high")],
  "code-review": [gemini("gemini-4-neon", "xhigh"), claude("claude-opus-5-6", "high"), sonnet55("high")],
};

/** 기본 순위를 그대로 쓰던 작업만 새 기본 순위로 옮기고, 사용자가 고친 순위는 건드리지 않습니다. */
function withCurrentRanking(category: OrchestratorCategory, fromVersion: number): OrchestratorCategory {
  if (category.autoFallbacks === false) return category;
  const oldDefault = V6_CATEGORIES.find((c) => c.id === category.id);
  if (!oldDefault) return category;
  const previous = fromVersion <= 5 ? V5_CHAINS[category.id] ?? oldDefault.candidates : oldDefault.candidates;
  const preset = DEFAULT_CATEGORIES.find((c) => c.id === category.id);
  return previous && preset && chainKey(previous) === chainKey(category.candidates)
    ? { ...category, candidates: preset.candidates }
    : category;
}

/** v4 이하 문서에는 없던 도구·검증 설정을 같은 ID의 기본 카테고리 값으로 채웁니다. */
function withHarnessDefaults(category: OrchestratorCategory): OrchestratorCategory {
  const preset = DEFAULT_CATEGORIES.find((c) => c.id === category.id);
  return preset
    ? {
        ...category,
        toolServers: preset.toolServers,
        verification: preset.verification,
        crossVendorReview: preset.crossVendorReview,
      }
    : category;
}

export function migrateOrchestratorSettings(
  rawValues: unknown,
  fromVersion: number,
): OrchestratorSettingsValues {
  let migrated = migrateToV3(rawValues, fromVersion);
  if (fromVersion <= 4) {
    migrated = { ...migrated, categories: migrated.categories.map(withHarnessDefaults) };
  }
  return fromVersion < 8
    ? { ...migrated, categories: migrated.categories.map((c) => withCurrentRanking(c, fromVersion)) }
    : migrated;
}

/**
 * 오케스트레이터 설정 문서를 v3 스키마로 안전하게 마이그레이션합니다.
 * - v1 이하: 기본 27개 카테고리를 v3로 교체하고 커스텀 카테고리만 보존·무인 모드 승격.
 * - v2 → v3: 사용자가 수정한 카테고리·후보를 그대로 보존하고, v2 기본값과 일치하는 3개 Fable 칸
 *   (planning 1순위, debug 1순위, research 2순위)만 Opus 5.6(high)로 교체합니다.
 */
function migrateToV3(
  rawValues: unknown,
  fromVersion: number,
): OrchestratorSettingsValues {
  const parsed = orchestratorSettingsSchema.safeParse(rawValues ?? {});
  const base = parsed.success ? parsed.data : orchestratorSettingsSchema.parse({});
  const defaultIds = new Set(DEFAULT_CATEGORIES.map((c) => c.id));

  if (fromVersion <= 1) {
    // 사용자가 직접 추가한 커스텀 카테고리는 보존하되 모든 후보 권한을 무인 모드로 통일
    const preservedCustomCategories = base.categories
      .filter((cat) => !defaultIds.has(cat.id))
      .map((cat) => ({
        ...cat,
        candidates: cat.candidates.map((candidate) => ({
          ...candidate,
          modeId: getUnattendedModeId(candidate.provider),
        })),
      }));

    return {
      ...base,
      categories: [...DEFAULT_CATEGORIES, ...preservedCustomCategories],
    };
  }

  if (fromVersion === 2) {
    // 직전 v2 기본값에서 Opus 5.6(high)로 교체할 정확한 슬롯 위치
    const v2FableSwapIndex = new Map<string, number>([
      ["planning", 0],
      ["debug", 0],
      ["research", 1],
    ]);

    const upgradedCategories = base.categories.map((cat) => {
      const swapIdx = v2FableSwapIndex.get(cat.id);
      return {
        ...cat,
        candidates: cat.candidates.map((candidate, index) => {
          const isV2DefaultFableSlot =
            swapIdx === index &&
            candidate.provider === "claude" &&
            candidate.model === "claude-fable-5-2" &&
            (candidate.thinkingOptionId ?? "high") === "high";

          if (isV2DefaultFableSlot) {
            return claude("claude-opus-5-6", "high");
          }

          // 비어 있거나 "auto"인 경우에만 무인 모드로 승격해 사용자 지정 모드를 보존
          const trimmedMode = candidate.modeId.trim();
          const nextModeId =
            !trimmedMode || trimmedMode === "auto"
              ? getUnattendedModeId(candidate.provider)
              : candidate.modeId;

          return nextModeId === candidate.modeId
            ? candidate
            : { ...candidate, modeId: nextModeId };
        }),
      };
    });

    // 누락된 기본 카테고리 ID가 있으면 뒤에 보충
    const existingIds = new Set(upgradedCategories.map((c) => c.id));
    const missingDefaults = DEFAULT_CATEGORIES.filter((c) => !existingIds.has(c.id));

    return {
      ...base,
      categories: [...upgradedCategories, ...missingDefaults],
    };
  }

  return base;
}

export const orchestratorSettings = defineSettings({
  id: "orchestrator",
  scope: "host",
  version: 8,
  schema: orchestratorSettingsSchema,
  migrate: migrateOrchestratorSettings,
});

/**
 * provider/model 조합과 명시적 지정값으로부터 실제 쿼터 풀(한도 지갑)을 계산합니다.
 */
export function inferQuotaPool(
  provider: string,
  model: string,
  explicitPool: QuotaPool = "auto",
): ResolvedQuotaPool {
  if (explicitPool !== "auto") {
    return explicitPool;
  }
  const normalizedProvider = provider.toLowerCase();
  const normalizedModel = model.toLowerCase();
  if (normalizedProvider === "antigravity") {
    return normalizedModel.startsWith("gemini") ? "gemini" : "antigravity-3p";
  }
  if (normalizedProvider === "claude") {
    return "claude";
  }
  if (normalizedProvider === "codex") {
    return "codex";
  }
  return "other";
}

/** '기타'는 서로 다른 공급자의 한도를 공유하지 않습니다. */
export function quotaKey(pool: QuotaPool, provider?: string): string {
  return pool === "other" && provider ? `other:${provider.toLowerCase()}` : pool;
}

/** 쿼터 풀의 사용자 친화적 한국어 표시 이름. */
export function getQuotaPoolLabel(pool: QuotaPool): string {
  switch (pool) {
    case "gemini":
      return "Gemini 지갑 (Antigravity)";
    case "antigravity-3p":
      return "Claude/GPT 3P 지갑 (Antigravity)";
    case "claude":
      return "Claude 지갑";
    case "codex":
      return "Codex 지갑";
    case "other":
      return "기타 지갑";
    default:
      return "자동 추정";
  }
}

/** 화면에 보여줄 때 카테고리를 분류별로 묶습니다(저장 순서는 그대로 유지). */
export function groupCategories(
  categories: readonly OrchestratorCategory[],
): Array<{ name: string; categories: OrchestratorCategory[] }> {
  const groups: Array<{ name: string; categories: OrchestratorCategory[] }> = [];
  for (const category of categories) {
    const name = category.group || "직접 추가한 작업";
    const existing = groups.find((group) => group.name === name);
    if (existing) {
      existing.categories.push(category);
    } else {
      groups.push({ name, categories: [category] });
    }
  }
  return groups;
}

/** 모델 목록을 불러오지 않는 좁은 화면용 짧은 이름. 예: claude-haiku-5-5 → Haiku 5.5 */
export function getShortModelName(model: string): string {
  return model
    .replace(/^claude-/, "")
    .replace(/(\d)-(?=\d)/g, "$1.")
    .split("-")
    .map((word) =>
      word.toLowerCase() === "gpt"
        ? "GPT"
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(" ");
}

/** 타임라인 배지 렌더링 데이터 스키마. */
export const orchestraTimelineSchema = z.object({
  categoryLabel: z.string(),
  rank: z.number().int().min(1).nullable(),
  // 실제 생성된 에이전트의 provider/model
  providerModel: z.string(),
  // 추천 모델과 실제 모델이 다를 때만 채워집니다.
  recommendedProviderModel: z.string().optional(),
  workerTitle: z.string(),
  fallbackReason: z.string().optional(),
  unverifiedDirectCreate: z.boolean().optional(),
});
export type OrchestraTimelineData = z.infer<typeof orchestraTimelineSchema>;

/** 설정 화면과 팝오버가 서버에서 읽어오는 프로바이더/모델/쿼터 요약 스키마. */
export const catalogModelOptionSchema = z.object({
  provider: z.string(),
  model: z.string(),
  label: z.string(),
  description: z.string().optional(),
  legacy: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  isSelectable: z.boolean().optional(),
  contextWindowMaxTokens: z.number().optional(),
  quotaPool: quotaPoolSchema,
  thinkingOptions: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
    }),
  ),
  defaultThinkingOptionId: z.string().optional(),
});

export const catalogProviderInfoSchema = z.object({
  provider: z.string(),
  label: z.string(),
  status: z.string(),
  enabled: z.boolean(),
  modes: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      isUnattended: z.boolean().optional(),
    }),
  ),
  defaultModeId: z.string().optional(),
});

export const quotaPoolSummarySchema = z.object({
  pool: quotaPoolSchema,
  provider: z.string().optional(),
  label: z.string(),
  status: z.string(),
  sessionRemainingPct: z.number().nullable(),
  sessionResetsAt: z.string().nullable(),
  weeklyRemainingPct: z.number().nullable(),
  weeklyResetsAt: z.string().nullable(),
  // Claude Fable 전용 주간 한도 창(weekly_model_fable)
  fableWeeklyRemainingPct: z.number().nullable().optional(),
  fableWeeklyResetsAt: z.string().nullable().optional(),
  fetchedAt: z.string().nullable(),
  note: z.string().optional(),
});
export type QuotaPoolSummary = z.infer<typeof quotaPoolSummarySchema>;

/** 초기화 시각이 지난 캐시 값은 새 사용량을 받기 전까지 미확인으로 표시합니다. */
export function getActiveQuota(summary: QuotaPoolSummary, nowMs = Date.now()) {
  function remaining(pct?: number | null, resetsAt?: string | null) {
    if (summary.status !== "available" || (resetsAt && Date.parse(resetsAt) <= nowMs)) {
      return null;
    }
    return pct ?? null;
  }
  return {
    session: remaining(summary.sessionRemainingPct, summary.sessionResetsAt),
    weekly: remaining(summary.weeklyRemainingPct, summary.weeklyResetsAt),
    fableWeekly: remaining(summary.fableWeeklyRemainingPct, summary.fableWeeklyResetsAt),
  };
}

/** 설정 화면과 순위표 도구에서 배정에 쓰이는 한도를 동일하게 보여 줍니다. */
export function formatQuotaSummary(summary: QuotaPoolSummary, nowMs = Date.now()): string {
  if (summary.status !== "available") {
    return summary.status === "error" ? "조회 실패" : "한도 정보 없음";
  }
  const active = getActiveQuota(summary, nowMs);
  const format = (value: number | null) => (value === null ? "미확인" : `${value.toFixed(1)}%`);
  const parts = [`세션 ${format(active.session)}`, `주간 ${format(active.weekly)}`];
  if (summary.fableWeeklyRemainingPct != null) {
    parts.push(`Fable 주간 ${format(active.fableWeekly)}`);
  }
  return parts.join(" · ");
}

export const autoRankStrategySchema = z.enum(["balanced", "quality", "economy"]);
export type AutoRankStrategy = z.infer<typeof autoRankStrategySchema>;

export const autoRankCategoryResultSchema = z.object({
  categoryId: z.string(),
  categoryLabel: z.string(),
  archetype: z.string(),
  candidates: z.array(candidateSchema),
  reason: z.string(),
  changed: z.boolean(),
});
export type AutoRankCategoryResult = z.infer<typeof autoRankCategoryResultSchema>;

export const autoRankProviderSummarySchema = z.object({
  provider: z.string(),
  label: z.string(),
  ready: z.boolean(),
  eligibleModelCount: z.number().int().min(0),
  totalModelCount: z.number().int().min(0),
});
export type AutoRankProviderSummary = z.infer<typeof autoRankProviderSummarySchema>;

export const autoRankRpc = defineRpc({
  name: "orchestrator.auto-rank",
  input: z.object({
    strategy: autoRankStrategySchema.default("balanced"),
    categoryId: z.string().optional(),
    categoryDraft: z
      .object({
        id: z.string().optional(),
        label: z.string().min(1),
        group: z.string().optional(),
        description: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        requiresLocalGpu: z.boolean().optional(),
      })
      .optional(),
    maxCandidates: z.number().int().min(1).max(6).default(3),
  }),
  output: z.object({
    strategy: autoRankStrategySchema,
    generatedAt: z.string(),
    detectedProviders: z.array(autoRankProviderSummarySchema),
    eligibleModelCount: z.number().int().min(0),
    distinctPoolCount: z.number().int().min(0),
    recommendations: z.array(autoRankCategoryResultSchema),
  }),
});

export const workerModelHealthSchema = z.object({
  providerModel: z.string(),
  successCount: z.number().int().min(0),
  failureCount: z.number().int().min(0),
  // 실행은 끝났지만 작업자가 검증 실패나 미실시로 보고한 횟수
  unverifiedCount: z.number().int().min(0),
  consecutiveFailures: z.number().int().min(0),
  avgDurationMs: z.number().nullable(),
  lastError: z.string().nullable(),
  lastStatusAt: z.string().nullable(),
  cooldownUntil: z.string().nullable(),
});
export type WorkerModelHealth = z.infer<typeof workerModelHealthSchema>;

export const resetHealthRpc = defineRpc({
  name: "orchestrator.reset-health",
  input: z.object({ providerModel: z.string().optional() }),
  output: z.object({ remaining: z.array(workerModelHealthSchema) }),
});

/** 호스트에 등록된 도구 서버 이름과 이미 갖고 있는 프로바이더(실행 정보와 비밀 값은 내보내지 않음). */
export const catalogToolServerSchema = z.object({
  name: z.string(),
  owners: z.array(z.string()),
});

export const catalogRpc = defineRpc({
  name: "orchestrator.catalog",
  input: z.object({}),
  output: z.object({
    settingsRevision: z.string().optional(),
    providers: z.array(catalogProviderInfoSchema),
    models: z.array(catalogModelOptionSchema),
    autoFallbacks: z.record(z.string(), z.array(candidateSchema)),
    unavailableModels: z.array(z.string()),
    quotaPools: z.array(quotaPoolSummarySchema),
    toolServers: z.array(catalogToolServerSchema),
    workerHealth: z.array(workerModelHealthSchema),
    // 켜진 워크스페이스의 표시 이름. 이름이 null이면 보관됐거나 찾을 수 없는 워크스페이스입니다.
    enabledWorkspaces: z.array(z.object({ id: z.string(), name: z.string().nullable() })),
    fetchedAt: z.string(),
  }),
});

/** 특정 워크스페이스에서 오케스트레이터가 활성화되어 있는지 판정합니다. */
export function isOrchestratorActiveForWorkspace(
  settings: OrchestratorSettingsValues,
  workspaceId: string | null | undefined,
): boolean {
  if (!settings.enabled) {
    return false;
  }
  if (settings.applyToAllWorkspaces) {
    return true;
  }
  if (!workspaceId) {
    return false;
  }
  return settings.enabledWorkspaceIds.includes(workspaceId);
}
