import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const idSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "영문 소문자, 숫자, 하이픈만 사용합니다.");

const ownedPathsSchema = z
  .array(z.string().min(1))
  .min(1)
  .describe("수정할 수 있는 파일 또는 폴더. 작업 폴더 기준 상대 경로이며 와일드카드는 쓸 수 없습니다.");

export const taskInputSchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(60),
  instructions: z.string().min(1).describe("이 내용만 읽고 작업할 수 있는 구체적인 지시"),
  acceptance: z.string().min(1).describe("완료를 확인하는 방법. 실행할 명령이나 눈으로 볼 결과"),
  ownedPaths: ownedPathsSchema,
  dependsOn: z.array(idSchema).default([]).describe("같은 분야에서 먼저 끝나야 하는 작업 ID"),
  category: z.string().default("").describe("모델을 고를 때 쓰는 작업 유형 ID"),
});
export type TaskInput = z.infer<typeof taskInputSchema>;
/** 작업 유형을 확인해 GPU 사용 여부까지 정한 작업 */
export type ResolvedTask = TaskInput & { requiresGpu: boolean };

export const departmentInputSchema = z.object({
  id: idSchema,
  role: z.string().min(1).describe("맡은 분야. 예: 3D 모델링, 게임플레이 코드, 사운드"),
  title: z.string().min(1).max(60),
  goal: z.string().min(1).describe("이 분야가 끝났을 때 만족해야 할 상태"),
  ownedPaths: ownedPathsSchema,
  deliverables: z.array(z.string().min(1)).min(1).describe("다른 분야가 넘겨받을 결과물"),
  dependsOn: z.array(idSchema).default([]).describe("먼저 끝나야 하는 분야 ID. 병렬 처리를 위해 최소한으로 적습니다."),
  tasks: z
    .array(taskInputSchema)
    .max(3)
    .default([])
    .describe("작업 1~3개로 끝나는 작은 분야면 여기에 직접 적습니다. 팀장 없이 작업자가 바로 시작합니다. 큰 분야는 비워 두면 팀장이 나눕니다."),
});
export type DepartmentInput = z.infer<typeof departmentInputSchema>;
export const planInputSchema = z.object({
  title: z.string().min(1).max(60),
  goal: z.string().min(1).describe("사용자가 원하는 최종 결과"),
  contracts: z
    .string()
    .min(1)
    .describe("모든 분야가 지킬 공통 규약: 엔진과 버전, 폴더 구조, 파일 이름과 형식, 분야끼리 주고받는 인터페이스. 3D가 있으면 단위, 위쪽 축과 앞 방향, 기준점, 실제 크기, 충돌체, 재질까지 정합니다."),
  acceptance: z
    .array(z.string().min(1))
    .min(1)
    .max(10)
    .describe("완성품의 합격 기준. 독립 검수자가 직접 실행해 하나씩 합격과 불합격을 가릴 수 있는 문장으로 적습니다."),
  departments: z.array(departmentInputSchema).min(1).max(8),
});
export type PlanInput = z.infer<typeof planInputSchema>;

export const reportInputSchema = z.object({
  status: z.enum(["done", "failed"]),
  summary: z.string().min(1).describe("만든 것, 결정한 것, 남은 문제"),
  files: z.array(z.string().min(1)).default([]).describe("만들거나 고친 파일. 작업 폴더 기준 상대 경로"),
  verification: z.string().min(1).describe("실제로 확인한 방법과 결과. 확인하지 못했으면 그 이유"),
});
export type ReportInput = z.infer<typeof reportInputSchema>;

export const verdictInputSchema = z.object({
  results: z
    .array(
      z.object({
        criterion: z.number().int().min(1).describe("합격 기준 번호"),
        passed: z.boolean(),
        evidence: z.string().min(1).describe("실행한 명령이나 조작과 실제로 본 결과"),
      }),
    )
    .min(1),
  notes: z.string().default("").describe("기준에는 없지만 사용자가 겪을 문제"),
});
export type Verdict = z.infer<typeof verdictInputSchema>;

export type NodeReport = ReportInput & { issues: string[] };

export interface RunState {
  agentId: string | null;
  /** 에이전트의 턴이 진행 중이거나 시작을 기다리는 상태 */
  active: boolean;
  model: string | null;
  attempts: number;
  excludedModels: string[];
  nudged: boolean;
  lastError: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** 모델별로 실패한 이유 */
  failures?: { model: string; error: string }[];
  /** GPU처럼 다른 작업이 쓰는 자리가 나기를 기다리는 상태 */
  waiting?: { reason: string; until: number } | null;
}

export type TaskStatus = "pending" | "running" | "done" | "failed" | "blocked";
export type DepartmentStatus =
  | "pending"
  | "planning"
  | "working"
  | "reviewing"
  | "done"
  | "failed"
  | "blocked";
export type ProjectStatus =
  | "awaiting_approval"
  | "running"
  | "integrating"
  | "verifying"
  | "done"
  | "failed"
  | "cancelled"
  | "discarded";

export interface Task extends TaskInput {
  status: TaskStatus;
  requiresGpu: boolean;
  report: NodeReport | null;
  run: RunState;
}

export interface Department extends Omit<DepartmentInput, "tasks"> {
  status: DepartmentStatus;
  tasks: Task[];
  /** 총괄이 작업을 직접 나눠 팀장을 두지 않는 분야 */
  ledByDirector: boolean;
  /** 작업을 제출한 횟수 */
  rounds: number;
  /** 총괄이 보완을 요청한 횟수 */
  fixes: number;
  fixRequest: string | null;
  /** 팀장에게 검토 요청을 보내야 하는 상태 */
  needsWake: boolean;
  report: NodeReport | null;
  run: RunState;
}

export interface Review {
  /** 독립 검수를 시작한 횟수 */
  rounds: number;
  verdict: Verdict | null;
  /** 검수하지 못했거나 검수 뒤에 바뀐 사정 */
  note: string | null;
  run: RunState;
}

export interface ModelChoice {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface Project {
  id: string;
  title: string;
  goal: string;
  contracts: string;
  acceptance: string[];
  review: Review;
  cwd: string;
  directorId: string;
  directorModel: ModelChoice;
  status: ProjectStatus;
  /** 승인 카드를 대화에 붙였는지 여부 */
  cardPosted: boolean;
  createdAt: number;
  closingSummary: string | null;
  departments: Department[];
}

export const studioSettings = defineSettings({
  id: "studio",
  scope: "host",
  version: 1,
  schema: z.object({
    /** 사용자가 직접 켠 워크스페이스에서만 동작합니다. */
    enabledWorkspaceIds: z.array(z.string()).default([]),
    maxConcurrent: z.number().int().min(1).max(12).default(4),
    maxAttempts: z.number().int().min(1).max(4).default(2),
    maxRounds: z.number().int().min(1).max(6).default(3),
    /** 0이면 독립 검수를 하지 않습니다. */
    maxReviews: z.number().int().min(0).max(4).default(2),
    leadCategory: z.string().default("planning"),
    reviewCategory: z.string().default("code-review"),
  }),
});
export type StudioSettings = z.infer<typeof studioSettings.schema>;

export function isActiveIn(settings: StudioSettings, workspaceId: string | null): boolean {
  return workspaceId !== null && settings.enabledWorkspaceIds.includes(workspaceId);
}

const viewStatusSchema = z.string();
export const projectViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  contracts: z.string(),
  status: viewStatusSchema,
  closingSummary: z.string().nullable(),
  acceptance: z.array(z.object({ text: z.string(), passed: z.boolean().nullable(), evidence: z.string().nullable() })),
  review: z.object({ model: z.string().nullable(), note: z.string().nullable() }),
  departments: z.array(
    z.object({
      id: z.string(),
      role: z.string(),
      title: z.string(),
      goal: z.string(),
      status: viewStatusSchema,
      ownedPaths: z.array(z.string()),
      dependsOn: z.array(z.string()),
      model: z.string().nullable(),
      note: z.string().nullable(),
      tasks: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          status: viewStatusSchema,
          model: z.string().nullable(),
          note: z.string().nullable(),
        }),
      ),
    }),
  ),
});
export type ProjectView = z.infer<typeof projectViewSchema>;

export const projectFeed = defineSubscription({
  name: "studio.project",
  input: z.object({ projectId: z.string() }),
  event: projectViewSchema.nullable(),
});

export const projectActionRpc = defineRpc({
  name: "studio.project-action",
  input: z.object({
    projectId: z.string(),
    action: z.enum(["approve", "discard", "cancel"]),
  }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** 켜고 끈 결과를 이미 열린 대화에 적용합니다. 응답 중이면 끝난 뒤 적용하고 applied는 false입니다. */
export const refreshAgentRpc = defineRpc({
  name: "studio.refresh-agent",
  input: z.object({ agentId: z.string() }),
  output: z.object({ applied: z.boolean() }),
});

export const PROJECT_CARD_KIND = "studio-project";
export const PROJECT_CARD_VERSION = 1;
export const projectCardSchema = z.object({ projectId: z.string(), title: z.string() });
export type ProjectCardData = z.infer<typeof projectCardSchema>;

export const STATUS_LABELS: Record<ProjectStatus | DepartmentStatus | TaskStatus, string> = {
  awaiting_approval: "승인 대기",
  running: "진행 중",
  integrating: "통합 확인 중",
  verifying: "독립 검수 중",
  done: "완료",
  failed: "실패",
  cancelled: "중지됨",
  discarded: "폐기됨",
  pending: "대기",
  planning: "작업 분할 중",
  working: "작업 중",
  reviewing: "결과 검토 중",
  blocked: "선행 작업 실패로 보류",
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status as keyof typeof STATUS_LABELS] ?? status;
}
