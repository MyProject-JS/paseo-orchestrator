import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isInsideOwned, pathsOverlap } from "./plan";

/** 작업물이 아니라 도구가 만드는 폴더. 점으로 시작하는 폴더도 함께 제외합니다. */
const GENERATED_FOLDERS = new Set(["node_modules", "__pycache__", "Library", "Temp", "Logs", "obj"]);
const PATHSPEC = process.platform === "win32" ? ":(top,literal,icase)" : ":(top,literal)";
const MAX_FILES = 20_000;
const MAX_CHECKPOINT_FILE_BYTES = 50 * 1024 * 1024;

interface FileState {
  size: number;
  modified: number;
}
type Snapshot = Map<string, FileState>;

export interface Checkpoint {
  id: string;
  time: string;
  label: string;
}

/** 폴더의 파일 상태를 읽습니다. 파일이 너무 많으면 null입니다. */
export async function scanFolder(root: string): Promise<Snapshot | null> {
  const files: Snapshot = new Map();
  const folders = [""];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        const path = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && !GENERATED_FOLDERS.has(entry.name)) {
            folders.push(path);
          }
        } else if (entry.isFile() && entry.name !== ".git") {
          const info = await stat(join(root, path)).catch(() => null);
          if (info) {
            files.set(path, { size: info.size, modified: info.mtimeMs });
          }
        }
      }),
    );
    if (files.size > MAX_FILES) {
      return null;
    }
  }
  return files;
}

export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const changed = [...after].flatMap(([path, state]) => {
    const previous = before.get(path);
    return previous?.size === state.size && previous.modified === state.modified ? [] : [path];
  });
  const removed = [...before.keys()].filter((path) => !after.has(path));
  return [...changed, ...removed].sort();
}

/** 담당 경로 밖의 변경을 찾고, 사용자의 저장소와 분리된 Git 저장소에 복구 지점을 남깁니다. */
export class WorkspaceGuard {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly directory: string) {}

  async begin(agentId: string, cwd: string): Promise<void> {
    const snapshot = await scanFolder(cwd);
    if (snapshot) {
      this.snapshots.set(agentId, snapshot);
    } else {
      console.log(`[paseo-studio] 파일이 ${MAX_FILES}개를 넘어 담당 경로 밖의 변경을 확인하지 않습니다: ${cwd}`);
    }
  }

  /** 시작할 때의 상태를 모르면 null입니다. */
  async changesOutside(agentId: string, cwd: string, allowed: readonly string[]): Promise<string[] | null> {
    const before = this.snapshots.get(agentId);
    const after = before && (await scanFolder(cwd));
    return after ? changedFiles(before, after).filter((path) => !isInsideOwned(allowed, path)) : null;
  }

  forget(agentId: string) {
    this.snapshots.delete(agentId);
  }

  checkpoint(projectId: string, cwd: string, label: string, paths: readonly string[]): Promise<void> {
    return this.enqueue(projectId, async () => {
      await this.save(projectId, cwd, label, paths);
    });
  }

  async list(projectId: string, cwd: string): Promise<Checkpoint[]> {
    const output = await this.git(projectId, cwd, ["log", "--format=%h%x09%cI%x09%s"]).catch(() => "");
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id = "", time = "", ...label] = line.split("\t");
        return { id, time, label: label.join("\t") };
      });
  }

  /** 되돌리기 직전 상태도 복구 지점으로 남겨 다시 돌아갈 수 있게 합니다. */
  async restore(projectId: string, cwd: string, checkpointId: string, paths: readonly string[]): Promise<void> {
    await this.enqueue(projectId, async () => {
      const files = await this.save(projectId, cwd, `되돌리기 직전 (${checkpointId})`, paths);
      const output = await this.git(projectId, cwd, ["ls-files", "-z", "--with-tree", checkpointId]);
      const known = output.split("\0").filter(Boolean);
      const affected = known.filter((file) => isInsideOwned(paths, file));
      const unsaved = [...files].flatMap(([file, { size }]) =>
        size > MAX_CHECKPOINT_FILE_BYTES && pathsOverlap([file], affected) ? [file] : [],
      );
      if (unsaved.length > 0) {
        throw new Error(`현재 상태를 저장할 수 없을 만큼 큰 파일이 있어 덮어쓰지 않았습니다: ${unsaved.join(", ")}`);
      }
      const recorded = (await this.git(projectId, cwd, ["log", "--format=%b", checkpointId])).split("\n").filter(Boolean);
      const unrecorded = paths.filter((path) => !isInsideOwned(recorded, path));
      if (unrecorded.length > 0) {
        throw new Error(`이 복구 지점까지 한 번도 저장하지 않은 경로입니다: ${unrecorded.join(", ")}`);
      }
      const covered = paths.filter((path) => known.some((file) => isInsideOwned([path], file)));
      if (covered.length === 0) {
        throw new Error("이 경로에는 저장된 파일이 없습니다.");
      }
      const targets = covered.map((path) => `${PATHSPEC}${path === "." ? "" : path}`);
      const source = `--source=${checkpointId}`;
      await this.git(projectId, cwd, ["restore", source, "--staged", "--worktree", "--", ...targets]);
      // Windows에서는 대소문자만 바뀐 이름을 되돌릴 때 방금 쓴 파일까지 지워질 수 있어 빠진 파일을 다시 씁니다.
      const missing = await this.git(projectId, cwd, ["ls-files", "-z", "--deleted", "--", ...targets]);
      await this.git(projectId, cwd, ["checkout-index", "-z", "--stdin"], missing);
      await this.commit(projectId, cwd, `${checkpointId} 시점으로 되돌림: ${covered.join(", ")}`, covered);
    });
  }

  private async save(projectId: string, cwd: string, label: string, paths: readonly string[]): Promise<Snapshot> {
    const files = await scanFolder(cwd);
    if (!files) {
      throw new Error(`파일이 ${MAX_FILES}개를 넘어 복구 지점을 남길 수 없습니다.`);
    }
    await this.prepare(projectId, cwd);
    const tracked = (await this.git(projectId, cwd, ["ls-files", "-z"])).split("\0").filter(Boolean);
    // 저장할 수 없을 만큼 커진 파일은 지워진 것으로 기록하지 않습니다.
    const removed = tracked.filter((path) => !files.has(path));
    const present = [...files].flatMap(([path, { size }]) => (size <= MAX_CHECKPOINT_FILE_BYTES ? [path] : []));
    const update = (option: string, targets: readonly string[]) =>
      this.git(
        projectId,
        cwd,
        ["update-index", option, "-z", "--stdin"],
        targets.filter((path) => isInsideOwned(paths, path)).join("\0"),
      );
    // 파일이 같은 이름의 폴더로 바뀌었을 수 있어 지운 것부터 반영합니다.
    await update("--force-remove", removed);
    await update("--add", present);
    await this.commit(projectId, cwd, label, paths);
    return files;
  }

  private enqueue<Result>(projectId: string, run: () => Promise<Result>): Promise<Result> {
    const next = (this.queues.get(projectId) ?? Promise.resolve()).then(run, run);
    this.queues.set(projectId, next);
    return next;
  }

  private repository(projectId: string) {
    return join(this.directory, `${projectId}.git`);
  }

  private async prepare(projectId: string, cwd: string) {
    const repository = this.repository(projectId);
    if (await stat(join(repository, "HEAD")).catch(() => null)) {
      return;
    }
    await mkdir(repository, { recursive: true });
    await this.git(projectId, cwd, ["init", "-q"]);
    // 줄바꿈 변환이나 LFS 없이 파일을 있는 그대로 저장합니다.
    await mkdir(join(repository, "info"), { recursive: true });
    await writeFile(join(repository, "info", "attributes"), "* -text -filter -ident\n");
  }

  /** 본문에는 저장한 범위를 한 줄에 하나씩 적습니다. */
  private async commit(projectId: string, cwd: string, label: string, paths: readonly string[]) {
    const message = `${label.replace(/\s+/g, " ")}\n\n${paths.join("\n")}`;
    await this.git(projectId, cwd, ["commit", "-q", "--allow-empty", "-F", "-"], message);
  }

  private git(projectId: string, cwd: string, args: readonly string[], input = ""): Promise<string> {
    const { GIT_INDEX_FILE: _index, GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...env } = process.env;
    const config = [
      "user.name=Studio",
      "user.email=studio@localhost",
      "commit.gpgsign=false",
      "core.hooksPath=/dev/null",
      "core.autocrlf=false",
      "core.longpaths=true",
      "core.fsmonitor=false",
    ].flatMap((entry) => ["-c", entry]);
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [`--git-dir=${this.repository(projectId)}`, `--work-tree=${cwd}`, ...config, ...args],
        { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout)),
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  }
}
