import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { EngineError, PAUSE_LONG_MS, PAUSE_SHORT_MS } from "./engine";

const COMMAND = "claude";
const ANSWER_LIMIT_MS = 20_000;
/** 다른 Claude Code 안에서 실행된 것으로 오해하지 않게 지우는 환경 변수 */
const NESTED_SESSION_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"];
/** 이전 모델은 이 값으로, 새 모델은 --effort로 답하기 전에 생각하는 시간을 줄입니다. */
const NO_THINKING_ENV = { MAX_THINKING_TOKENS: "0" };

interface ResultEvent {
  type: string;
  is_error?: boolean;
  result?: string;
}

interface Waiting {
  resolve(answer: string): void;
  reject(error: Error): void;
}

export interface ClaudeSessionOptions {
  model: string;
  systemPromptFile: string;
  cwd: string;
}

/** 도구와 개인 설정 없이 켜 두고 한 번에 한 글씩 묻는 Claude Code */
export class ClaudeSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private waiting: Waiting | null = null;
  private failure: Error | null = null;
  private errorOutput = "";

  constructor({ model, systemPromptFile, cwd }: ClaudeSessionOptions) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...NO_THINKING_ENV };
    for (const name of NESTED_SESSION_ENV) delete env[name];
    this.child = spawnProcess(
      COMMAND,
      [
        "-p",
        "--model",
        model,
        "--effort",
        "low",
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--system-prompt-file",
        systemPromptFile,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
      { cwd, env, stdio: "pipe", windowsHide: true },
    );
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.fail(
        error.code === "ENOENT"
          ? new EngineError("이 PC에서 Claude Code를 찾지 못했습니다.", PAUSE_LONG_MS)
          : new EngineError(`Claude Code를 실행하지 못했습니다: ${error.message}`, PAUSE_SHORT_MS),
      );
    });
    this.child.on("close", () => {
      const detail = this.errorOutput.trim().slice(-200);
      this.fail(new EngineError(`Claude Code가 종료되었습니다${detail ? `: ${detail}` : "."}`, PAUSE_SHORT_MS));
    });
    // 종료된 뒤 쓰면 나는 오류는 close에서 이미 알립니다.
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.errorOutput = (this.errorOutput + chunk.toString("utf8")).slice(-2000);
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.read(line));
  }

  get isOpen(): boolean {
    return this.failure === null;
  }

  ask(content: string): Promise<string> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<string>((resolve, reject) => {
      const limit = setTimeout(() => {
        this.fail(new EngineError("Claude가 응답하지 않습니다.", PAUSE_SHORT_MS));
        void this.close();
      }, ANSWER_LIMIT_MS);
      this.waiting = {
        resolve: (answer) => {
          clearTimeout(limit);
          resolve(answer);
        },
        reject: (error) => {
          clearTimeout(limit);
          reject(error);
        },
      };
      this.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    });
  }

  close(): Promise<void> {
    return terminateProcess(this.child);
  }

  private read(line: string) {
    let event: ResultEvent;
    try {
      event = JSON.parse(line) as ResultEvent;
    } catch {
      return;
    }
    if (event.type !== "result") return;
    const waiting = this.waiting;
    this.waiting = null;
    if (event.is_error) {
      waiting?.reject(new EngineError(`Claude 오류: ${(event.result ?? "").slice(0, 200)}`, PAUSE_SHORT_MS));
    } else {
      waiting?.resolve(event.result ?? "");
    }
  }

  private fail(error: Error) {
    this.failure ??= error;
    this.waiting?.reject(this.failure);
    this.waiting = null;
  }
}
