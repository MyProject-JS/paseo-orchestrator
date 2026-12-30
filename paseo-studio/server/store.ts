import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "../shared/studio";

const RENAME_RETRY_DELAYS_MS = [20, 80, 320];

/** Windows에서는 다른 프로그램이 파일을 읽는 동안 바꿀 수 없어 잠시 뒤 다시 시도합니다. */
async function replaceFile(from: string, to: string) {
  for (const delay of RENAME_RETRY_DELAYS_MS) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  await rename(from, to);
}

/** 프로젝트를 파일 하나씩 저장해 플러그인을 다시 불러와도 이어서 진행합니다. */
export class ProjectStore {
  private readonly pending = new Map<string, string>();
  private writing: Promise<void> | null = null;

  constructor(private readonly directory: string) {}

  async loadAll(): Promise<Project[]> {
    await mkdir(this.directory, { recursive: true });
    const names = (await readdir(this.directory)).filter((name) => name.endsWith(".json"));
    const loaded = await Promise.all(
      names.map(async (name) => {
        try {
          return JSON.parse(await readFile(join(this.directory, name), "utf8")) as Project;
        } catch (error) {
          console.error(`[paseo-studio] 프로젝트 파일을 읽지 못했습니다(${name}):`, error);
          return null;
        }
      }),
    );
    return loaded.filter((project) => project !== null);
  }

  save(project: Project) {
    this.pending.set(project.id, JSON.stringify(project, null, 2));
    this.writing ??= this.drain().finally(() => {
      this.writing = null;
    });
  }

  async flush(): Promise<void> {
    await this.writing;
  }

  private async drain(): Promise<void> {
    // 같은 순간에 이어지는 변경을 한 번에 저장합니다.
    await Promise.resolve();
    while (this.pending.size > 0) {
      const [id, body] = this.pending.entries().next().value!;
      this.pending.delete(id);
      const target = join(this.directory, `${id}.json`);
      try {
        await writeFile(`${target}.tmp`, body, "utf8");
        await replaceFile(`${target}.tmp`, target);
      } catch (error) {
        console.error(`[paseo-studio] 프로젝트를 저장하지 못했습니다(${id}):`, error);
      }
    }
  }
}
