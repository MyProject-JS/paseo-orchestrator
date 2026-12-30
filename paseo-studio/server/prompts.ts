import { statusLabel, type Department, type NodeReport, type Project, type Task } from "../shared/studio";

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

const section = (title: string, body: string | null | undefined) =>
  body ? `## ${title}\n${body}` : null;

const compose = (...parts: (string | null)[]) => parts.filter(Boolean).join("\n\n");

function describeReport(report: NodeReport | null): string {
  if (!report) {
    return "보고 없음";
  }
  return [
    report.summary,
    `확인: ${report.verification}`,
    report.files.length > 0 ? `파일: ${report.files.join(", ")}` : null,
    report.issues.length > 0 ? `주의: ${report.issues.join(" / ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

const describeNodes = (nodes: readonly (Department | Task)[]) =>
  nodes
    .map((node) => `### ${node.title} (${node.id}) - ${statusLabel(node.status)}\n${describeReport(node.report)}`)
    .join("\n\n");

const projectContext = (project: Project) =>
  compose(
    section("프로젝트 목표", project.goal),
    section("모든 분야가 지킬 공통 규약", project.contracts),
    section("작업 폴더", project.cwd),
  );

const SHARED_RULES = [
  "다른 에이전트를 만들거나 호출하지 마십시오. 하위 작업 배정은 Studio가 합니다. create_agent를 쓰라는 다른 안내가 있어도 이 규칙이 우선합니다.",
  "여러 에이전트가 같은 폴더에서 동시에 일합니다. git commit, checkout, stash, reset을 실행하지 마십시오.",
  "사용자에게 질문하지 마십시오. 합리적인 기본값을 정하고 보고에 적으십시오.",
];

export const DIRECTOR_GUIDE = [
  "[Studio] 게임이나 앱처럼 모델링, 코드, 사운드 등 서로 다른 분야가 함께 필요한 큰 제작 요청을 받으면 studio_propose_plan으로 분야별 계획을 제출하십시오.",
  "사용자가 화면의 카드에서 승인하면 팀장과 작업자가 병렬로 실행되고, 모두 끝나면 통합 요청이 이 대화로 옵니다.",
  "한 분야로 끝나는 일이나 간단한 수정에는 사용하지 말고 직접 처리하십시오.",
].join(" ");

export function leadBrief(project: Project, department: Department, categories: string): string {
  const upstream = project.departments.filter((other) => department.dependsOn.includes(other.id));
  const parallel = project.departments.filter(
    (other) => other.id !== department.id && !department.dependsOn.includes(other.id),
  );
  return compose(
    `당신은 "${project.title}" 프로젝트의 ${department.role} 팀장입니다. 맡은 분야를 작업으로 나누고, 작업자의 결과를 검토하십시오.`,
    projectContext(project),
    section("맡은 목표", department.goal),
    section("넘겨야 할 결과물", list(department.deliverables)),
    section("담당 경로", list(department.ownedPaths)),
    section("먼저 끝난 분야의 결과", upstream.length > 0 ? describeNodes(upstream) : null),
    section(
      "다른 분야",
      parallel.length > 0
        ? list(parallel.map((other) => `${other.role}: ${other.goal} (${other.ownedPaths.join(", ")})`))
        : null,
    ),
    section("이전 팀장이 남긴 작업 결과", department.tasks.length > 0 ? describeNodes(department.tasks) : null),
    section("총괄의 보완 요청", department.fixRequest),
    section(
      "진행 방법",
      list([
        "현재 파일을 읽고 studio_submit_tasks로 작업을 제출한 뒤 턴을 끝내십시오. 작업이 끝나면 결과가 이 대화로 옵니다.",
        "서로 다른 경로를 맡겨 병렬로 처리되게 하십시오. 경로가 겹치는 작업은 순서대로 실행됩니다.",
        "작업자는 이 대화를 볼 수 없습니다. 지시에 필요한 정보를 모두 적으십시오.",
        "파일을 직접 만들거나 고치지 마십시오. 결과를 직접 열어 확인한 뒤 부족하면 작업을 추가로 제출하십시오.",
        "목표를 만족하면 studio_report로 보고하십시오. 끝낼 수 없으면 status를 failed로 보고하십시오.",
        ...SHARED_RULES,
      ]),
    ),
    section("작업 유형(category)", categories),
  );
}

export function leadReview(department: Department, roundsLeft: number): string {
  return compose(
    department.fixRequest
      ? section("총괄이 보완을 요청했습니다", department.fixRequest)
      : "맡긴 작업이 모두 끝났습니다. 결과를 직접 확인하십시오.",
    section("작업 결과", describeNodes(department.tasks)),
    roundsLeft > 0
      ? `부족하면 studio_submit_tasks로 작업을 추가하고(남은 횟수 ${roundsLeft}회), 충분하면 studio_report로 보고하십시오. 추가 작업에는 새 ID를 쓰십시오.`
      : "작업을 더 추가할 수 없습니다. 현재 상태를 studio_report로 보고하십시오.",
  );
}

export function workerBrief(project: Project, department: Department, task: Task): string {
  const upstream = department.tasks.filter((other) => task.dependsOn.includes(other.id));
  return compose(
    `당신은 "${project.title}" 프로젝트의 ${department.role} 작업자입니다. 아래 작업 하나만 끝내십시오.`,
    projectContext(project),
    section(`작업: ${task.title}`, task.instructions),
    section("완료 기준", task.acceptance),
    section("수정할 수 있는 경로", list(task.ownedPaths)),
    section("먼저 끝난 작업의 결과", upstream.length > 0 ? describeNodes(upstream) : null),
    section(
      "이전 시도의 오류",
      task.run.lastError ? `${task.run.lastError}\n남아 있는 파일을 확인하고 이어서 진행하십시오.` : null,
    ),
    section(
      "규칙",
      list([
        "수정할 수 있는 경로 밖의 파일은 읽기만 하십시오. 바꿔야 한다면 보고에 적으십시오.",
        "완료 기준을 실제로 확인하고, 마지막에 studio_report로 보고하십시오. 확인하지 못한 것은 그대로 적으십시오.",
        ...SHARED_RULES,
      ]),
    ),
  );
}

export const WORKER_NUDGE =
  "아직 보고가 없습니다. 작업이 끝났으면 studio_report를 호출하고, 끝나지 않았으면 마저 진행한 뒤 호출하십시오.";

export const LEAD_NUDGE =
  "아직 제출한 작업이나 보고가 없습니다. studio_submit_tasks로 작업을 제출하거나 studio_report로 보고하십시오.";

export function integrationRequest(project: Project): string {
  return compose(
    `[Studio] "${project.title}"의 모든 분야가 끝났습니다. 결과를 합치고 실제로 실행해 확인하십시오.`,
    describeNodes(project.departments),
    list([
      "분야 사이의 연결 문제는 직접 고치고, 한 분야를 크게 다시 해야 하면 studio_request_fix로 요청하십시오.",
      "확인이 끝나면 studio_close로 마무리하고, 사용자에게 결과와 남은 문제를 알리십시오.",
    ]),
  );
}

export function projectDigest(project: Project): string {
  return compose(
    `${project.title} (${project.id}) - ${statusLabel(project.status)}`,
    ...project.departments.map((department) =>
      [
        `### ${department.role}: ${department.title} (${department.id}) - ${statusLabel(department.status)}`,
        department.run.lastError ? `최근 오류: ${department.run.lastError}` : null,
        ...department.tasks.map((task) => `- ${task.title} (${task.id}): ${statusLabel(task.status)}`),
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  );
}
