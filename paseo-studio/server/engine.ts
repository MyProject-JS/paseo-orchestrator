import { randomUUID } from "node:crypto";
import type {
  Department,
  ModelChoice,
  NodeReport,
  PlanInput,
  Project,
  ProjectView,
  ResolvedTask,
  Review,
  RunState,
  StudioSettings,
  Task,
  Verdict,
} from "../shared/studio";
import { checkNodes, pathsOverlap } from "./plan";
import {
  integrationRequest,
  LEAD_NUDGE,
  leadBrief,
  leadReview,
  REVIEWER_NUDGE,
  reviewerBrief,
  reviewFailed,
  reviewPassed,
  reviewSkipped,
  WORKER_NUDGE,
  workerBrief,
} from "./prompts";

export type AgentRole = "lead" | "worker" | "reviewer";

export type PlanDraft = Omit<PlanInput, "departments"> & {
  departments: (Omit<PlanInput["departments"][number], "tasks"> & { tasks: ResolvedTask[] })[];
};

export interface LaunchRequest {
  agentId: string;
  parentAgentId: string;
  role: AgentRole;
  title: string;
  prompt: string;
  cwd: string;
  category: string;
  requiresGpu: boolean;
  assignment: Assignment;
}

/** 배정된 모델. `route`는 paseo-orchestrator가 배정했을 때만 있습니다. */
export interface Assignment {
  choice: ModelChoice;
  route?: { id: string; labels: Record<string, string>; rules: string[] };
}

export interface ModelRequest {
  callerAgentId: string;
  category: string;
  taskSummary: string;
  excluded: readonly string[];
  failures: readonly { model: string; error: string }[];
  director: ModelChoice;
  /** 총괄과 다른 회사의 모델을 먼저 고릅니다. */
  independent: boolean;
}

/** 엔진이 Paseo에 요청하는 동작 */
export interface AgentGateway {
  /** 자리가 날 때까지 기다려야 하면 이유를, 쓸 수 있는 모델이 없으면 null을 돌려줍니다. */
  pickModel(request: ModelRequest): Promise<Assignment | { wait: string } | null>;
  /** 배정받았지만 쓰지 않게 된 자리를 돌려줍니다. */
  release(assignment: Assignment): void;
  launch(request: LaunchRequest): Promise<void>;
  send(agentId: string, text: string): Promise<void>;
  stop(agentId: string): Promise<void>;
  /** 다시 쓰지 않을 에이전트의 기록을 지웁니다. */
  forget(agentId: string): void;
}

export type TurnOutcome =
  | { kind: "completed"; lastMessage: string | null; backgroundWork: boolean }
  | { kind: "failed"; message: string }
  | { kind: "canceled" };

type Located =
  | { role: "lead"; project: Project; department: Department; run: RunState }
  | { role: "worker"; project: Project; department: Department; task: Task; run: RunState }
  | { role: "reviewer"; project: Project; run: RunState };

export class StudioError extends Error {}

const MAX_TASKS_PER_DEPARTMENT = 30;
const WAIT_MS = 15_000;

const isWaiting = (run: RunState) => (run.waiting?.until ?? 0) > Date.now();

const newRun = (): RunState => ({
  agentId: null,
  active: false,
  model: null,
  attempts: 0,
  excludedModels: [],
  nudged: false,
  lastError: null,
  startedAt: null,
  endedAt: null,
});

const newReview = (): Review => ({ rounds: 0, verdict: null, note: null, run: newRun() });

const newTask = (input: ResolvedTask): Task => ({ ...input, status: "pending", report: null, run: newRun() });

export const modelKey = (choice: ModelChoice) => `${choice.provider}/${choice.model}`;

const isSettled = (status: string) => status === "done" || status === "failed" || status === "blocked";

const isOpen = (status: string | undefined) =>
  status === "awaiting_approval" || status === "running" || status === "integrating" || status === "verifying";

const failureReport = (summary: string): NodeReport => ({
  status: "failed",
  summary,
  files: [],
  verification: "확인하지 못했습니다.",
  issues: [],
});

/** 팀장이 없는 분야는 작업 보고를 모아 분야의 보고로 씁니다. */
const summarizeTasks = (tasks: readonly Task[]): NodeReport => {
  const reports = tasks.flatMap((task) => (task.report ? [{ title: task.title, ...task.report }] : []));
  return {
    status: tasks.every((task) => task.status === "done") ? "done" : "failed",
    summary: reports.map((report) => `${report.title}: ${report.summary}`).join("\n"),
    files: reports.flatMap((report) => report.files),
    verification: reports.map((report) => `${report.title}: ${report.verification}`).join("\n"),
    issues: reports.flatMap((report) => report.issues),
  };
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 총괄 → 팀장 → 작업자의 실행 순서를 정합니다.
 * 상태는 동기적으로만 바꾸고, Paseo 호출은 결과를 기다리지 않고 따로 실행합니다.
 */
export class StudioEngine {
  private readonly projects = new Map<string, Project>();
  /** 도구를 붙일 수 없어 보고 도구를 쓰지 못하는 에이전트 */
  private readonly toolless = new Set<string>();

  constructor(
    private readonly deps: {
      gateway: AgentGateway;
      settings: () => StudioSettings;
      describeCategories: () => string;
      onChange: (project: Project) => void;
    },
  ) {}

  restore(projects: readonly Project[]) {
    for (const project of projects) {
      // 이전 버전이 저장한 파일에는 없는 항목을 채웁니다.
      project.acceptance ??= [];
      project.review ??= newReview();
      this.projects.set(project.id, project);
    }
  }

  get(projectId: string): Project | null {
    return this.projects.get(projectId) ?? null;
  }

  latestFor(directorId: string): Project | null {
    return (
      [...this.projects.values()]
        .filter((project) => project.directorId === directorId)
        .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null
    );
  }

  /** 아직 카드를 붙이지 않은 승인 대기 계획을 한 번만 돌려줍니다. */
  takeUnpostedPlan(directorId: string): Project | null {
    const project = this.latestFor(directorId);
    if (project?.status !== "awaiting_approval" || project.cardPosted) {
      return null;
    }
    project.cardPosted = true;
    this.changed(project);
    return project;
  }

  /** 총괄이 아직 마무리하지 않은 프로젝트가 있는지 확인합니다. */
  hasOpenProject(directorId: string): boolean {
    return isOpen(this.latestFor(directorId)?.status);
  }

  roleOf(agentId: string): AgentRole | null {
    return this.locate(agentId)?.role ?? null;
  }

  markToolless(agentId: string) {
    this.toolless.add(agentId);
  }

  activeRuns(): RunState[] {
    return [...this.liveProjects()].flatMap((project) => this.runsOf(project)).filter((run) => run.active);
  }

  propose(plan: PlanDraft, director: { id: string; cwd: string; model: ModelChoice }): Project {
    const { nodes, errors } = checkNodes(plan.departments);
    const departments = nodes.map((node) => {
      const checked = checkNodes(node.tasks, { within: node.ownedPaths });
      errors.push(...checked.errors);
      return { ...node, tasks: checked.nodes.map(newTask) };
    });
    if (errors.length > 0) {
      throw new StudioError(errors.join("\n"));
    }
    const current = this.latestFor(director.id);
    if (current && current.status !== "awaiting_approval" && isOpen(current.status)) {
      throw new StudioError(
        `이 대화에서 "${current.title}" 프로젝트가 진행 중입니다. studio_close로 마무리한 뒤 다시 제출하십시오.`,
      );
    }
    if (current?.status === "awaiting_approval") {
      current.status = "discarded";
      this.changed(current);
    }
    const project: Project = {
      id: `st-${randomUUID().slice(0, 8)}`,
      title: plan.title,
      goal: plan.goal,
      contracts: plan.contracts,
      acceptance: plan.acceptance,
      review: newReview(),
      cwd: director.cwd,
      directorId: director.id,
      directorModel: director.model,
      status: "awaiting_approval",
      cardPosted: false,
      createdAt: Date.now(),
      closingSummary: null,
      departments: departments.map((department) => ({
        ...department,
        status: "pending",
        ledByDirector: department.tasks.length > 0,
        rounds: 0,
        fixes: 0,
        fixRequest: null,
        needsWake: false,
        report: null,
        run: newRun(),
      })),
    };
    this.projects.set(project.id, project);
    this.changed(project);
    return project;
  }

  approve(projectId: string) {
    const project = this.requireProject(projectId);
    if (project.status !== "awaiting_approval") {
      throw new StudioError("승인을 기다리는 계획이 아닙니다.");
    }
    project.status = "running";
    this.changed(project);
    this.pump();
  }

  discard(projectId: string) {
    const project = this.requireProject(projectId);
    if (project.status !== "awaiting_approval") {
      throw new StudioError("승인을 기다리는 계획이 아닙니다.");
    }
    project.status = "discarded";
    this.changed(project);
  }

  cancel(projectId: string, summary = "사용자가 중지했습니다.") {
    this.close(this.requireProject(projectId), "cancelled", summary);
  }

  closeFor(directorId: string, outcome: "done" | "failed" | "cancelled", summary: string): Project {
    const project = this.latestFor(directorId);
    if (!project) {
      throw new StudioError("이 대화에서 만든 프로젝트가 없습니다.");
    }
    if (outcome !== "cancelled" && project.status !== "integrating") {
      throw new StudioError("모든 분야가 끝나 통합 요청이 온 뒤에 마무리할 수 있습니다.");
    }
    const { acceptance, review } = project;
    if (outcome === "done" && acceptance.length > 0 && review.rounds < this.deps.settings().maxReviews) {
      review.rounds += 1;
      review.verdict = null;
      review.note = null;
      review.run = newRun();
      project.status = "verifying";
      project.closingSummary = summary;
      this.changed(project);
      this.pump();
      return project;
    }
    if (outcome === "done" && review.rounds > 0) {
      review.note = "마지막 독립 검수에서 불합격한 뒤 고친 내용은 다시 검수하지 않았습니다.";
    }
    this.close(project, outcome, summary);
    return project;
  }

  /** 검수 판정도 저장만 하고, 상태는 턴이 끝날 때 바꿉니다. */
  judge(agentId: string, verdict: Verdict) {
    const found = this.locate(agentId);
    if (found?.role !== "reviewer" || found.project.status !== "verifying" || !found.run.active) {
      throw new StudioError("지금은 판정을 받을 수 없습니다.");
    }
    const { acceptance, review } = found.project;
    const judged = verdict.results.map((result) => result.criterion).sort((a, b) => a - b);
    if (judged.length !== acceptance.length || judged.some((criterion, index) => criterion !== index + 1)) {
      throw new StudioError(`합격 기준 1번부터 ${acceptance.length}번까지 빠짐없이 한 번씩 판정하십시오.`);
    }
    review.verdict = verdict;
    this.changed(found.project);
  }

  submitTasks(agentId: string, inputs: readonly ResolvedTask[]): Department {
    const found = this.locate(agentId);
    if (found?.role !== "lead") {
      throw new StudioError("팀장만 작업을 제출할 수 있습니다.");
    }
    const { project, department } = found;
    if (project.status !== "running" || (department.status !== "planning" && department.status !== "reviewing")) {
      throw new StudioError("지금은 작업을 제출할 수 없습니다. 진행 중인 작업이 끝나면 결과가 전달됩니다.");
    }
    // 한 턴에 여러 번 나누어 제출하면 한 차례로 셉니다.
    const opensRound = !department.tasks.some((task) => !isSettled(task.status));
    if (opensRound && department.rounds >= this.deps.settings().maxRounds) {
      throw new StudioError("작업을 제출할 수 있는 횟수를 모두 썼습니다. studio_report로 현재 상태를 보고하십시오.");
    }
    if (department.tasks.length + inputs.length > MAX_TASKS_PER_DEPARTMENT) {
      throw new StudioError(`한 분야에는 작업을 ${MAX_TASKS_PER_DEPARTMENT}개까지 둘 수 있습니다.`);
    }
    const { nodes, errors } = checkNodes(inputs, {
      existing: department.tasks,
      within: department.ownedPaths,
    });
    if (errors.length > 0) {
      throw new StudioError(errors.join("\n"));
    }
    if (opensRound) {
      department.rounds += 1;
    }
    department.report = null;
    department.tasks.push(...nodes.map(newTask));
    this.changed(project);
    this.pump();
    return department;
  }

  /** 보고를 확인하는 데 필요한 범위. `concurrentPaths`는 같은 시간에 실행된 다른 작업의 담당 경로입니다. */
  reportScope(agentId: string) {
    const found = this.locate(agentId);
    if (!found || found.role === "reviewer" || !this.accepts(found) || !found.run.active) {
      throw new StudioError("지금은 보고를 받을 수 없습니다.");
    }
    const { project, role, run } = found;
    const node = found.role === "worker" ? found.task : found.department;
    const concurrentPaths = [...this.projects.values()]
      .filter((other) => other.cwd === project.cwd)
      .flatMap((other) => other.departments.flatMap((department) => department.tasks))
      .filter((task) => task.run !== run && (task.run.active || (task.run.endedAt ?? 0) >= (run.startedAt ?? 0)))
      .flatMap((task) => task.ownedPaths);
    return { project, role, title: node.title, ownedPaths: node.ownedPaths, concurrentPaths };
  }

  /** 보고는 저장만 하고, 상태는 에이전트의 턴이 끝날 때 바꿉니다. */
  report(agentId: string, report: NodeReport) {
    const found = this.locate(agentId);
    if (!found || found.role === "reviewer" || found.project.status !== "running" || !found.run.active) {
      throw new StudioError("지금은 보고를 받을 수 없습니다.");
    }
    if (found.role === "worker") {
      found.task.report = report;
    } else {
      if (found.department.tasks.some((task) => !isSettled(task.status))) {
        throw new StudioError("아직 끝나지 않은 작업이 있습니다. 턴을 끝내면 결과가 전달됩니다.");
      }
      found.department.report = report;
    }
    this.changed(found.project);
  }

  requestFix(directorId: string, departmentId: string, instructions: string): Department {
    const project = this.latestFor(directorId);
    if (project?.status !== "integrating") {
      throw new StudioError("모든 분야가 끝난 뒤에 보완을 요청할 수 있습니다.");
    }
    const department = project.departments.find((candidate) => candidate.id === departmentId);
    if (!department) {
      throw new StudioError(`없는 분야입니다. 가능한 ID: ${project.departments.map((d) => d.id).join(", ")}`);
    }
    if (department.status === "blocked") {
      throw new StudioError("선행 분야가 실패해 시작하지 못했습니다. 실패한 선행 분야를 먼저 보완하십시오.");
    }
    if (department.fixes >= this.deps.settings().maxRounds) {
      throw new StudioError("이 분야에 보완을 요청할 수 있는 횟수를 모두 썼습니다. 직접 고치십시오.");
    }
    // 팀장이 없던 작은 분야도 보완할 때는 팀장을 새로 둡니다.
    const relaunch = department.status === "failed" || department.run.agentId === null;
    department.fixes += 1;
    department.rounds = 0;
    department.fixRequest = instructions;
    department.report = null;
    if (relaunch) {
      department.run = newRun();
      department.status = "pending";
      department.ledByDirector = false;
    } else {
      department.status = "reviewing";
      department.needsWake = true;
    }
    for (const other of project.departments) {
      if (other.status === "blocked") {
        other.status = "pending";
        other.report = null;
      }
    }
    project.status = "running";
    this.changed(project);
    this.pump();
    return department;
  }

  turnEnded(agentId: string, outcome: TurnOutcome) {
    const found = this.locate(agentId);
    if (!found || !this.accepts(found) || !found.run.active) {
      return;
    }
    const { project, run } = found;
    const reported =
      found.role === "reviewer"
        ? found.project.review.verdict
        : found.role === "worker"
          ? found.task.report
          : found.department.report;
    const handedOff =
      found.role === "lead" && found.department.tasks.some((task) => !isSettled(task.status));

    if (outcome.kind === "completed" && outcome.backgroundWork && !reported && !handedOff) {
      return;
    }
    run.active = false;
    run.endedAt = Date.now();

    if (handedOff && found.role === "lead") {
      found.department.status = "working";
    } else if (found.role === "reviewer" && reported) {
      this.finishReview(project);
    } else if (found.role !== "reviewer" && reported) {
      this.settle(found, reported as NodeReport);
    } else if (outcome.kind === "canceled") {
      this.giveUp(found, "실행이 중간에 취소되었습니다.");
    } else if (outcome.kind === "failed") {
      this.retry(found, outcome.message);
    } else if (this.toolless.has(agentId)) {
      this.retry(found, "이 모델에는 보고 도구를 붙일 수 없어 결과를 확인할 수 없습니다.");
    } else if (!run.nudged) {
      run.nudged = true;
      run.active = true;
      this.deliver(agentId, { lead: LEAD_NUDGE, worker: WORKER_NUDGE, reviewer: REVIEWER_NUDGE }[found.role]);
    } else {
      this.retry(found, "보고 없이 끝났습니다.");
    }
    this.changed(project);
    this.pump();
  }

  /** 실행할 수 있는 일을 빈자리만큼 시작합니다. */
  pump() {
    for (const project of this.liveProjects()) {
      if (project.status === "running") {
        this.advance(project);
      }
    }
    for (const start of this.collectReady()) {
      if (this.activeRuns().length >= this.deps.settings().maxConcurrent) {
        return;
      }
      start();
    }
  }

  view(project: Project): ProjectView {
    const note = (node: Department | Task) =>
      isSettled(node.status)
        ? (node.report?.summary ?? node.run.lastError)
        : (node.run.waiting?.reason ?? node.run.lastError);
    // 중지하거나 폐기한 프로젝트에서 끝나지 않은 항목은 프로젝트의 상태로 보여 줍니다.
    const stopped = project.status === "cancelled" || project.status === "discarded";
    const shown = (status: string) => (stopped && !isSettled(status) ? project.status : status);
    return {
      id: project.id,
      title: project.title,
      goal: project.goal,
      contracts: project.contracts,
      status: project.status,
      closingSummary: project.closingSummary,
      acceptance: project.acceptance.map((text, index) => {
        const result = project.review.verdict?.results.find(({ criterion }) => criterion === index + 1);
        return { text, passed: result?.passed ?? null, evidence: result?.evidence ?? null };
      }),
      review: { model: project.review.run.model, note: project.review.note ?? project.review.run.waiting?.reason ?? null },
      departments: project.departments.map((department) => ({
        id: department.id,
        role: department.role,
        title: department.title,
        goal: department.goal,
        status: shown(department.status),
        ownedPaths: department.ownedPaths,
        dependsOn: department.dependsOn,
        model: department.run.model,
        note: note(department),
        tasks: department.tasks.map((task) => ({
          id: task.id,
          title: task.title,
          status: shown(task.status),
          model: task.run.model,
          note: note(task),
        })),
      })),
    };
  }

  private *liveProjects() {
    for (const project of this.projects.values()) {
      if (project.status !== "awaiting_approval" && isOpen(project.status)) {
        yield project;
      }
    }
  }

  private runsOf(project: Project): RunState[] {
    return [
      project.review.run,
      ...project.departments.flatMap((department) => [
        department.run,
        ...department.tasks.map((task) => task.run),
      ]),
    ];
  }

  private requireProject(projectId: string): Project {
    const project = this.projects.get(projectId);
    if (!project) {
      throw new StudioError("프로젝트를 찾지 못했습니다.");
    }
    return project;
  }

  private locate(agentId: string): Located | null {
    for (const project of this.projects.values()) {
      if (project.review.run.agentId === agentId) {
        return { role: "reviewer", project, run: project.review.run };
      }
      for (const department of project.departments) {
        if (department.run.agentId === agentId) {
          return { role: "lead", project, department, run: department.run };
        }
        const task = department.tasks.find((candidate) => candidate.run.agentId === agentId);
        if (task) {
          return { role: "worker", project, department, task, run: task.run };
        }
      }
    }
    return null;
  }

  private changed(project: Project) {
    this.deps.onChange(project);
  }

  private close(project: Project, status: "done" | "failed" | "cancelled", summary: string) {
    if (!isOpen(project.status)) {
      throw new StudioError("이미 끝난 프로젝트입니다.");
    }
    project.status = status;
    project.closingSummary = summary;
    for (const run of this.runsOf(project)) {
      run.waiting = null;
      if (run.active && run.agentId) {
        run.active = false;
        run.endedAt = Date.now();
        void this.deps.gateway.stop(run.agentId).catch((error) => {
          run.lastError = `중지하지 못했습니다: ${errorMessage(error)}`;
          this.changed(project);
        });
      }
    }
    this.changed(project);
    this.pump();
  }

  private accepts(found: Located): boolean {
    return found.project.status === (found.role === "reviewer" ? "verifying" : "running");
  }

  private notifyDirector(project: Project, text: string) {
    void this.deps.gateway.send(project.directorId, text).catch((error) => {
      console.error("[paseo-studio] 총괄에게 알리지 못했습니다:", error);
    });
  }

  private finishReview(project: Project) {
    const { review } = project;
    if (review.verdict?.results.some((result) => !result.passed)) {
      project.status = "integrating";
      this.notifyDirector(project, reviewFailed(project, Math.max(0, this.deps.settings().maxReviews - review.rounds)));
      return;
    }
    project.status = "done";
    this.notifyDirector(project, review.verdict ? reviewPassed(project) : reviewSkipped(project));
  }

  private giveUp(found: Located, message: string) {
    if (found.run.agentId) {
      this.deps.gateway.forget(found.run.agentId);
    }
    if (found.role === "reviewer") {
      found.project.review.note = `독립 검수를 하지 못했습니다: ${message}`;
      this.finishReview(found.project);
    } else {
      this.settle(found, failureReport(message));
    }
  }

  private settle(found: Exclude<Located, { role: "reviewer" }>, report: NodeReport) {
    const node = found.role === "worker" ? found.task : found.department;
    node.report = report;
    node.status = report.status;
    if (found.role === "lead") {
      found.department.fixRequest = null;
    }
  }

  private retry(found: Located, message: string) {
    const { run } = found;
    run.lastError = message;
    if (run.attempts >= this.deps.settings().maxAttempts) {
      this.giveUp(found, message);
      return;
    }
    if (run.model) {
      run.excludedModels.push(run.model);
      run.failures = [...(run.failures ?? []), { model: run.model, error: message }];
    }
    if (run.agentId) {
      this.deps.gateway.forget(run.agentId);
    }
    run.agentId = null;
    run.model = null;
    run.nudged = false;
    if (found.role !== "reviewer") {
      (found.role === "worker" ? found.task : found.department).status = "pending";
    }
  }

  private advance(project: Project) {
    let moved = true;
    while (moved) {
      moved = this.blockUnreachable(project.departments);
      for (const department of project.departments) {
        if (
          department.ledByDirector &&
          department.status === "pending" &&
          this.dependenciesDone(department, project.departments)
        ) {
          department.status = "working";
          moved = true;
        }
        if (department.status !== "working") {
          continue;
        }
        moved = this.blockUnreachable(department.tasks) || moved;
        if (department.tasks.every((task) => isSettled(task.status))) {
          if (department.ledByDirector) {
            department.report = summarizeTasks(department.tasks);
            department.status = department.report.status;
          } else {
            department.status = "reviewing";
            department.needsWake = true;
          }
          moved = true;
        }
      }
    }
    if (project.departments.every((department) => isSettled(department.status))) {
      project.status = "integrating";
      this.notifyDirector(project, integrationRequest(project));
    }
    this.changed(project);
  }

  private blockUnreachable(nodes: readonly (Department | Task)[]): boolean {
    let moved = false;
    for (const node of nodes) {
      const failed = nodes.find(
        (other) =>
          node.dependsOn.includes(other.id) && (other.status === "failed" || other.status === "blocked"),
      );
      if (node.status === "pending" && failed) {
        node.status = "blocked";
        node.report = failureReport(`선행 항목 "${failed.title}"이(가) 끝나지 않아 시작하지 못했습니다.`);
        moved = true;
      }
    }
    return moved;
  }

  /** 검토, 팀장, 작업자 순서로 시작 후보를 모읍니다. 조건은 시작 직전에 다시 확인합니다. */
  private collectReady(): (() => void)[] {
    const reviews: (() => void)[] = [];
    const leads: (() => void)[] = [];
    const workers: (() => void)[] = [];
    for (const project of this.liveProjects()) {
      if (project.status === "verifying" && !project.review.run.active && !isWaiting(project.review.run)) {
        reviews.push(() => this.startReviewer(project));
      }
      if (project.status !== "running") {
        continue;
      }
      for (const department of project.departments) {
        if (department.needsWake) {
          reviews.push(() => this.wakeLead(project, department));
        } else if (
          department.status === "pending" &&
          !isWaiting(department.run) &&
          this.dependenciesDone(department, project.departments)
        ) {
          leads.push(() => this.startLead(project, department));
        }
        for (const task of department.tasks) {
          if (department.status !== "pending" && !isSettled(department.status) && task.status === "pending" && !isWaiting(task.run) && this.dependenciesDone(task, department.tasks)) {
            workers.push(() => this.startWorker(project, department, task));
          }
        }
      }
    }
    return [...reviews, ...leads, ...workers];
  }

  private dependenciesDone(node: Department | Task, siblings: readonly (Department | Task)[]): boolean {
    return node.dependsOn.every((id) => siblings.find((other) => other.id === id)?.status === "done");
  }

  private conflicts(project: Project, task: Task): boolean {
    for (const other of this.liveProjects()) {
      for (const department of other.departments) {
        for (const running of department.tasks) {
          if (!running.run.active) {
            continue;
          }
          if (task.requiresGpu && running.requiresGpu) {
            return true;
          }
          if (other.cwd === project.cwd && pathsOverlap(task.ownedPaths, running.ownedPaths)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private wakeLead(project: Project, department: Department) {
    const { run } = department;
    department.needsWake = false;
    run.nudged = false;
    run.active = true;
    run.startedAt = Date.now();
    this.changed(project);
    const roundsLeft = this.deps.settings().maxRounds - department.rounds;
    this.deliver(run.agentId!, leadReview(department, roundsLeft));
  }

  private startReviewer(project: Project) {
    this.start(project, project.review.run, {
      parentAgentId: project.directorId,
      role: "reviewer",
      title: `${project.title} 독립 검수`.slice(0, 60),
      prompt: reviewerBrief(project),
      cwd: project.cwd,
      category: this.deps.settings().reviewCategory,
      requiresGpu: false,
    });
  }

  private startLead(project: Project, department: Department) {
    department.status = department.tasks.length > 0 ? "reviewing" : "planning";
    this.start(project, department.run, {
      parentAgentId: project.directorId,
      role: "lead",
      title: `${department.role} 팀장`,
      prompt: leadBrief(project, department, this.deps.describeCategories()),
      cwd: project.cwd,
      category: this.deps.settings().leadCategory,
      requiresGpu: false,
    });
  }

  private startWorker(project: Project, department: Department, task: Task) {
    if (this.conflicts(project, task)) {
      return;
    }
    task.status = "running";
    task.report = null;
    this.start(project, task.run, {
      parentAgentId: department.run.agentId ?? project.directorId,
      role: "worker",
      title: task.title,
      prompt: workerBrief(project, department, task),
      cwd: project.cwd,
      category: task.category,
      requiresGpu: task.requiresGpu,
    });
  }

  private start(project: Project, run: RunState, request: Omit<LaunchRequest, "agentId" | "assignment">) {
    const agentId = randomUUID();
    run.agentId = agentId;
    run.active = true;
    run.nudged = false;
    run.attempts += 1;
    run.startedAt = Date.now();
    run.waiting = null;
    this.changed(project);

    const launch = async () => {
      const assignment = await this.deps.gateway.pickModel({
        callerAgentId: request.parentAgentId,
        category: request.category,
        taskSummary: request.title,
        excluded: run.excludedModels,
        failures: run.failures ?? [],
        director: project.directorModel,
        independent: request.role === "reviewer",
      });
      if (!run.active || run.agentId !== agentId) {
        if (assignment && "choice" in assignment) {
          this.deps.gateway.release(assignment);
        }
        return;
      }
      if (!assignment) {
        run.attempts = this.deps.settings().maxAttempts;
        throw new Error("사용할 수 있는 모델이 남아 있지 않습니다.");
      }
      if ("wait" in assignment) {
        this.postpone(agentId, assignment.wait);
        return;
      }
      run.model = modelKey(assignment.choice);
      this.changed(project);
      await this.deps.gateway.launch({ ...request, agentId, assignment });
      // 만드는 동안 중지되었으면 방금 생긴 에이전트도 멈춥니다.
      if (!isOpen(project.status)) {
        await this.deps.gateway.stop(agentId);
      }
    };
    void launch().catch((error) => {
      this.turnEnded(agentId, { kind: "failed", message: errorMessage(error) });
    });
  }

  /** 실패로 세지 않고 되돌려 두었다가 잠시 뒤 다시 시작합니다. */
  private postpone(agentId: string, reason: string) {
    const found = this.locate(agentId);
    if (!found) {
      return;
    }
    const { run } = found;
    run.active = false;
    run.agentId = null;
    run.attempts -= 1;
    run.waiting = { reason, until: Date.now() + WAIT_MS };
    if (found.role !== "reviewer") {
      (found.role === "worker" ? found.task : found.department).status = "pending";
    }
    this.changed(found.project);
    setTimeout(() => this.pump(), WAIT_MS + 50).unref();
    this.pump();
  }

  private deliver(agentId: string, text: string) {
    void this.deps.gateway.send(agentId, text).catch((error) => {
      this.turnEnded(agentId, { kind: "failed", message: errorMessage(error) });
    });
  }
}
