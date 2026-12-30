import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ModelChoice } from "../shared/studio";

const RANKING_FILE = join("plugin-settings", "paseo-orchestrator", "orchestrator.json");

/** paseo-orchestrator의 설정 중 순위표에 필요한 부분만 읽습니다. */
const rankingSchema = z.object({
  values: z.object({
    categories: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        aliases: z.array(z.string()).default([]),
        requiresLocalGpu: z.boolean().default(false),
        candidates: z
          .array(
            z.object({
              provider: z.string(),
              model: z.string(),
              modeId: z.string().optional(),
              thinkingOptionId: z.string().optional(),
            }),
          )
          .default([]),
      }),
    ),
  }),
});
type Category = z.infer<typeof rankingSchema>["values"]["categories"][number];

export interface ProviderState {
  provider: string;
  ready: boolean;
  /** 모델 목록을 알 수 없으면 null */
  models: ReadonlySet<string> | null;
}

export function chooseModel(
  candidates: readonly ModelChoice[],
  excluded: readonly string[],
  providers: readonly ProviderState[],
): ModelChoice | null {
  return (
    candidates.find((candidate) => {
      const state = providers.find((entry) => entry.provider === candidate.provider);
      return (
        state?.ready === true &&
        (state.models === null || state.models.has(candidate.model)) &&
        !excluded.includes(`${candidate.provider}/${candidate.model}`)
      );
    }) ?? null
  );
}

/** 같은 회사의 모델인지 비교하는 이름. 한 프로바이더가 여러 회사의 모델을 제공하므로 모델 이름으로 판단합니다. */
const vendorOf = (choice: ModelChoice) => choice.model.split("-")[0];

export function preferOtherVendor(candidates: readonly ModelChoice[], author: ModelChoice): ModelChoice[] {
  const sameVendor = (candidate: ModelChoice) => Number(vendorOf(candidate) === vendorOf(author));
  return [...candidates].sort((a, b) => sameVendor(a) - sameVendor(b));
}

/** 기존 순위표를 작업 유형 목록으로 제공합니다. 파일이 없으면 빈 목록으로 동작합니다. */
export class CategoryCatalog {
  private categories: Category[] = [];

  constructor(private readonly paseoHome: string) {}

  async refresh(): Promise<void> {
    try {
      const raw = await readFile(join(this.paseoHome, RANKING_FILE), "utf8");
      this.categories = rankingSchema.parse(JSON.parse(raw)).values.categories;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("[paseo-studio] 모델 순위표를 읽지 못해 이전 값을 유지합니다:", error);
      }
    }
  }

  find(query: string): Category | null {
    const wanted = query.trim().toLowerCase();
    return (
      this.categories.find((category) =>
        [category.id, category.label, ...category.aliases].some((name) => name.toLowerCase() === wanted),
      ) ?? null
    );
  }

  get isEmpty(): boolean {
    return this.categories.length === 0;
  }

  describe(): string {
    return this.isEmpty
      ? "등록된 유형이 없습니다. category를 비워 두십시오."
      : this.categories.map((category) => `- ${category.id}: ${category.label}`).join("\n");
  }
}
