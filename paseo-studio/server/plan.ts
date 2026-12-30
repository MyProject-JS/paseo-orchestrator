interface GraphNode {
  id: string;
  dependsOn: string[];
  ownedPaths: string[];
}

const ROOT = ".";

/** 상대 경로를 비교할 수 있는 형태로 바꿉니다. 작업 폴더를 벗어나는 경로는 null입니다. */
export function normalizeRelativePath(input: string): string | null {
  const unified = input.trim().replace(/\\/g, "/");
  if (/^([a-z]:|\/|~)/i.test(unified) || /[*?]/.test(unified)) {
    return null;
  }
  const segments = unified.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    return null;
  }
  return segments.length === 0 ? ROOT : segments.join("/");
}

const comparable = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

export function containsPath(owner: string, path: string): boolean {
  const base = comparable(owner);
  const target = comparable(path);
  return base === ROOT || base === target || target.startsWith(`${base}/`);
}

export function isInsideOwned(ownedPaths: readonly string[], path: string): boolean {
  return ownedPaths.some((owned) => containsPath(owned, path));
}

export function pathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((a) => right.some((b) => containsPath(a, b) || containsPath(b, a)));
}

function findCycle(nodes: readonly GraphNode[]): string[] | null {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const finished = new Set<string>();
  const visit = (id: string, trail: string[]): string[] | null => {
    if (trail.includes(id)) {
      return [...trail.slice(trail.indexOf(id)), id];
    }
    if (finished.has(id)) {
      return null;
    }
    for (const next of byId.get(id)?.dependsOn ?? []) {
      const cycle = visit(next, [...trail, id]);
      if (cycle) {
        return cycle;
      }
    }
    finished.add(id);
    return null;
  };
  for (const node of nodes) {
    const cycle = visit(node.id, []);
    if (cycle) {
      return cycle;
    }
  }
  return null;
}

/**
 * 새 항목의 경로를 정규화하고, ID·의존 관계·담당 경로의 오류를 모읍니다.
 * `existing`은 이미 등록되어 의존 대상이 될 수 있는 항목입니다.
 */
export function checkNodes<Node extends GraphNode>(
  incoming: readonly Node[],
  options: { existing?: readonly GraphNode[]; within?: readonly string[] } = {},
): { nodes: Node[]; errors: string[] } {
  const existing = options.existing ?? [];
  const errors: string[] = [];
  const known = new Set(existing.map((node) => node.id));

  for (const node of incoming) {
    if (known.has(node.id)) {
      errors.push(`ID가 중복되었습니다: ${node.id}`);
    }
    known.add(node.id);
  }

  const nodes = incoming.map((node) => {
    const ownedPaths: string[] = [];
    for (const raw of node.ownedPaths) {
      const path = normalizeRelativePath(raw);
      if (path === null) {
        errors.push(`${node.id}: 작업 폴더 안의 상대 경로가 아닙니다: ${raw}`);
      } else if (options.within && !isInsideOwned(options.within, path)) {
        errors.push(`${node.id}: 맡은 범위(${options.within.join(", ")}) 밖의 경로입니다: ${raw}`);
      } else {
        ownedPaths.push(path);
      }
    }
    for (const dependency of node.dependsOn) {
      if (!known.has(dependency)) {
        errors.push(`${node.id}: 없는 항목에 의존합니다: ${dependency}`);
      }
    }
    return { ...node, ownedPaths };
  });

  const cycle = findCycle([...existing, ...nodes]);
  if (cycle) {
    errors.push(`의존 관계가 순환합니다: ${cycle.join(" → ")}`);
  }
  return { nodes, errors };
}
