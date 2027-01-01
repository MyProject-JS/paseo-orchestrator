import {
  inferCategoryArchetype,
  inferVerification,
  recommendCategoryRankings,
  type AutoRankProviderInput,
} from "../shared/auto-rank";
import { categorySchema, type OrchestratorSettingsValues } from "../shared/orchestrator";
import { matchCategory } from "./resolve";

// 전용 도구나 동시 실행 제한이 있는 작업은 기존 카테고리로 보내 같은 제약을 적용합니다.
function existingCategory(profile: string, text: string) {
  if (/blender|블렌더|\bfbx\b/i.test(text)) return "blender-3d";
  if (/lora|모델\s*(학습|설치)|파인튜닝|fine.tuning/i.test(text)) return "ai-setup";
  switch (profile) {
    case "visual-complex":
      return /3d|메시|mesh|모델링/i.test(text) ? "blender-3d" : "animation";
    case "visual-create":
      return /편집|보정|수정|제거|인페인트|업스케일|inpaint|upscale|edit/i.test(text) ? "image-edit" : "image-generate";
    case "vision-review": return "image-vision";
    case "vision-ocr": return "image-read";
    case "motion-vtuber": return "vtuber";
    case "web-search": return "search";
    case "deep-research": return "research";
    case "planning-debug": return /버그|오류|에러|디버깅|debug|bug|error/i.test(text) ? "debug" : "planning";
    case "chore-fast":
      if (/\bgit\b|깃|커밋|푸시|commit|push/i.test(text)) return "git";
      return /파일|폴더|압축|cleanup/i.test(text) ? "file-ops" : "run-check";
    case "coding": return /unity|유니티/i.test(text) ? "unity" : "coding";
    case "writing": return /prompt|프롬프트/i.test(text) ? "prompt" : "writing";
    case "pcb": case "cad": case "general": return undefined;
    default: return profile;
  }
}

/** 명시된 순위와 모호한 입력은 보존합니다. 자동 순위는 이번 요청에서만 사용합니다. */
export function planRouteCategory(
  settings: OrchestratorSettingsValues,
  providers: readonly AutoRankProviderInput[],
  query: string,
  summary: string,
  instructions = "",
) {
  const original = { settings, categoryQuery: query };
  const explicit = matchCategory(settings.categories, query);
  const automatic = /^(auto|자동)$/i.test(query.trim());
  if (explicit.kind === "exact" || (!automatic && explicit.kind !== "none")) return original;
  if (!settings.autoFallbacks) return original;

  const title = (automatic ? summary : query + " " + summary).trim();
  const named = matchCategory(settings.categories, summary);
  if (automatic && named.kind === "exact" && named.category.id !== "planning") {
    return { settings, categoryQuery: named.category.id };
  }
  // 짧은 제목만으로 분류가 안 될 때만 지시문을 참조합니다. 원문은 라벨에 저장하지 않습니다.
  const classify = (label: string) => inferCategoryArchetype({ id: "", label }, "general");
  let text = title;
  let profile = classify(text);
  if ((profile.id === "general" || profile.id === "planning-debug") && instructions) {
    text += " " + instructions.slice(0, 1500);
    profile = classify(text);
  }
  const target = existingCategory(profile.id, text);
  if (target) {
    // 삭제한 전용 카테고리를 일반 작업으로 되살리지 않습니다.
    const saved = settings.categories.find((c) => c.id === target);
    return saved ? { settings, categoryQuery: saved.id } : original;
  }
  const id = "auto-" + profile.id;
  const draft = { id, label: profile.label + " (자동)" };
  const saved = matchCategory(settings.categories, profile.id);
  if (saved.kind === "exact") return { settings, categoryQuery: saved.category.id };
  if (saved.kind === "ambiguous") return { settings, categoryQuery: profile.id };
  if (settings.categories.some((c) => c.id === id)) return { settings, categoryQuery: id };
  const { recommendations } = recommendCategoryRankings({
    providers, categories: [draft], maxCandidates: 6, taskText: text,
  });
  const category = categorySchema.parse({
    ...draft, candidates: recommendations[0]?.candidates ?? [],
    verification: inferVerification(draft), autoFallbacks: false,
  });
  return {
    settings: { ...settings, categories: [...settings.categories, category] },
    categoryQuery: id,
  };
}
