import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  projectActionRpc,
  projectFeed,
  statusLabel,
  type ProjectCardData,
  type ProjectView,
} from "../shared/studio";

type Theme = PluginTimelineItemProps["theme"];
type Action = "approve" | "discard" | "cancel";

const FAILED = new Set(["failed", "blocked", "cancelled"]);
const WAITING = new Set(["pending", "discarded"]);

function statusColor(theme: Theme, status: string): string {
  if (status === "done") return theme.colors.statusSuccess;
  if (FAILED.has(status)) return theme.colors.statusDanger;
  if (WAITING.has(status)) return theme.colors.foregroundMuted;
  return theme.colors.statusWarning;
}

function createStyles(theme: Theme) {
  const small = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const button = {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: theme.colors.border,
  };
  return {
    card: {
      padding: 12,
      marginVertical: 4,
      gap: 10,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    title: { flex: 1, color: theme.colors.foreground, fontSize: base, fontWeight: "600" as const },
    text: { color: theme.colors.foreground, fontSize: small },
    muted: { color: theme.colors.foregroundMuted, fontSize: small },
    department: { gap: 3, paddingTop: 8, borderTopWidth: 1, borderTopColor: theme.colors.border },
    department_title: { flex: 1, color: theme.colors.foreground, fontSize: small, fontWeight: "600" as const },
    task: { paddingLeft: 12, gap: 1 },
    task_title: { flex: 1, color: theme.colors.foreground, fontSize: small },
    status: { fontSize: small },
    primary: { ...button, backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
    secondary: button,
    primary_text: { color: theme.colors.accentForeground, fontSize: small, fontWeight: "600" as const },
  };
}

type Styles = ReturnType<typeof createStyles>;

function Status({ theme, styles, status }: { theme: Theme; styles: Styles; status: string }) {
  return <Text style={[styles.status, { color: statusColor(theme, status) }]}>{statusLabel(status)}</Text>;
}

function DepartmentRow({
  theme,
  styles,
  department,
  names,
}: {
  theme: Theme;
  styles: Styles;
  department: ProjectView["departments"][number];
  names: ReadonlyMap<string, string>;
}) {
  return (
    <View style={styles.department}>
      <View style={styles.row}>
        <Text style={styles.department_title}>
          {department.role}: {department.title}
        </Text>
        <Status theme={theme} styles={styles} status={department.status} />
      </View>
      <Text style={styles.muted}>
        {department.ownedPaths.join(", ")}
        {department.dependsOn.length > 0
          ? ` · 선행: ${department.dependsOn.map((id) => names.get(id) ?? id).join(", ")}`
          : ""}
        {department.model ? ` · ${department.model}` : ""}
      </Text>
      <Text style={styles.text} numberOfLines={3}>
        {department.note ?? department.goal}
      </Text>
      {department.tasks.map((task) => (
        <View key={task.id} style={styles.task}>
          <View style={styles.row}>
            <Text style={styles.task_title}>
              {task.title}
              {task.model ? <Text style={styles.muted}> · {task.model}</Text> : null}
            </Text>
            <Status theme={theme} styles={styles} status={task.status} />
          </View>
          {FAILED.has(task.status) && task.note ? (
            <Text style={styles.muted} numberOfLines={2}>
              {task.note}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

/** 완성품의 합격 기준과 독립 검수 결과 */
function Criteria({ theme, styles, project }: { theme: Theme; styles: Styles; project: ProjectView }) {
  const { acceptance, review } = project;
  return (
    <View style={styles.department}>
      <Text style={styles.department_title}>
        합격 기준{review.model ? <Text style={styles.muted}> · 검수: {review.model}</Text> : null}
      </Text>
      {acceptance.map(({ text, passed, evidence }, index) => (
        <View key={text} style={styles.task}>
          <View style={styles.row}>
            <Text style={styles.task_title}>
              {index + 1}. {text}
            </Text>
            {passed === null ? null : (
              <Text
                style={[
                  styles.status,
                  { color: passed ? theme.colors.statusSuccess : theme.colors.statusDanger },
                ]}
              >
                {passed ? "합격" : "불합격"}
              </Text>
            )}
          </View>
          {passed === false ? (
            <Text style={styles.muted} numberOfLines={3}>
              {evidence}
            </Text>
          ) : null}
        </View>
      ))}
      {review.note ? <Text style={styles.muted}>{review.note}</Text> : null}
    </View>
  );
}

/** 계획 승인과 진행 상황을 한곳에서 보여 주는 카드입니다. */
export function ProjectCard({ item, theme }: PluginTimelineItemProps<ProjectCardData>) {
  const { projectId, title } = item.data;
  const styles = useMemo(() => createStyles(theme), [theme]);
  const toast = useToast();
  const act = useRpc(projectActionRpc);
  const [project, setProject] = useState<ProjectView | null>(null);
  const [busy, setBusy] = useState(false);
  const feed = useSubscription(projectFeed, { projectId }, setProject);

  const run = async (action: Action) => {
    setBusy(true);
    try {
      const result = await act({ projectId, action });
      if (result.ok) {
        toast.show(result.message, { variant: "success" });
      } else {
        toast.error(result.message);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const button = (action: Action, label: string, primary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={() => void run(action)}
      style={[primary ? styles.primary : styles.secondary, busy ? { opacity: 0.5 } : null]}
    >
      <Text style={primary ? styles.primary_text : styles.text}>{label}</Text>
    </Pressable>
  );

  if (!project) {
    return (
      <View style={styles.card}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.muted}>
          {feed.status === "error"
            ? `진행 상황을 불러오지 못했습니다: ${feed.error.message}`
            : feed.status === "connecting"
              ? "불러오는 중입니다."
              : "저장된 프로젝트가 없습니다."}
        </Text>
      </View>
    );
  }

  const names = new Map(project.departments.map((department) => [department.id, department.role]));
  const awaiting = project.status === "awaiting_approval";
  const live = ["running", "integrating", "verifying"].includes(project.status);

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.title}>{project.title}</Text>
        <Status theme={theme} styles={styles} status={project.status} />
      </View>
      <Text style={styles.text}>{project.closingSummary ?? project.goal}</Text>
      {awaiting ? <Text style={styles.muted}>공통 규약: {project.contracts}</Text> : null}
      <Criteria theme={theme} styles={styles} project={project} />
      {project.departments.map((department) => (
        <DepartmentRow key={department.id} theme={theme} styles={styles} department={department} names={names} />
      ))}
      {awaiting ? (
        <>
          <Text style={styles.muted}>
            승인하면 하위 에이전트가 권한을 묻지 않는 모드로 실행될 수 있습니다. 수정할 점은 채팅에 적어 주십시오.
          </Text>
          <View style={styles.row}>
            {button("approve", "승인하고 시작", true)}
            {button("discard", "폐기")}
          </View>
        </>
      ) : null}
      {live ? <View style={styles.row}>{button("cancel", "모두 중지")}</View> : null}
    </View>
  );
}
