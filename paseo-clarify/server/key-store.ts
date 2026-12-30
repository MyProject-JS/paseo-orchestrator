import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EngineId } from "../shared/engines";

type Keys = Partial<Record<EngineId, string>>;

/** API 키를 설정과 분리해 이 PC의 플러그인 전용 파일에만 둡니다. */
export class KeyStore {
  private keys: Keys = {};

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      this.keys = JSON.parse(await readFile(this.path, "utf8")) as Keys;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  get(id: EngineId): string {
    return this.keys[id] ?? "";
  }

  async set(id: EngineId, key: string): Promise<void> {
    const { [id]: _previous, ...others } = this.keys;
    const next: Keys = key ? { ...others, [id]: key } : others;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    this.keys = next;
  }
}
