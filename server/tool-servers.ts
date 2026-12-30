import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHookPayload } from "@getpaseo/plugin/server";
import { z } from "zod";

type McpServers = PluginHookPayload<"agent.open.before">["request"]["mcpServers"];
export type ToolServerConfig = McpServers[string];

/** 호스트에 등록된 MCP 서버 하나와, 그 서버를 이미 자체 설정에 갖고 있는 프로바이더 목록. */
export interface ToolServerEntry {
  config: ToolServerConfig;
  owners: string[];
}
export type ToolServerRegistry = ReadonlyMap<string, ToolServerEntry>;

export interface ToolServerSource {
  provider: string;
  file: string;
}

const rawServerSchema = z.object({
  type: z.string().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  serverUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  disabled: z.boolean().optional(),
});
const harnessConfigSchema = z.object({
  mcpServers: z.record(z.string(), z.unknown()).nullish(),
});

/** 실행 정보를 플러그인 설정에 복사하지 않고, 각 하네스의 사용자 설정을 원본으로 씁니다. */
function defaultSources(): ToolServerSource[] {
  const home = os.homedir();
  return [
    { provider: "claude", file: path.join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json") },
    { provider: "antigravity", file: path.join(home, ".gemini", "config", "mcp_config.json") },
  ];
}

function toServerConfig(raw: unknown): ToolServerConfig | null {
  const parsed = rawServerSchema.safeParse(raw);
  if (!parsed.success || parsed.data.disabled) {
    return null;
  }
  const { type, command, args, env, headers } = parsed.data;
  if (command) {
    return { type: "stdio", command, args, env };
  }
  const url = parsed.data.url || parsed.data.serverUrl;
  return url ? { type: type === "sse" ? "sse" : "http", url, headers } : null;
}

async function readSource(source: ToolServerSource): Promise<Array<[string, ToolServerConfig]>> {
  let text: string;
  try {
    text = await readFile(source.file, "utf8");
  } catch {
    return [];
  }
  if (!text.trim()) {
    return [];
  }
  try {
    const { mcpServers } = harnessConfigSchema.parse(JSON.parse(text.replace(/^\uFEFF/, "")));
    return Object.entries(mcpServers ?? {}).flatMap(([name, raw]) => {
      const config = name ? toServerConfig(raw) : null;
      return config ? [[name, config] as [string, ToolServerConfig]] : [];
    });
  } catch {
    // 설정에 비밀 값이 있을 수 있으므로 내용은 로그에 남기지 않습니다.
    console.error(`[paseo-orchestrator] ${source.provider} MCP 설정을 해석하지 못했습니다.`);
    return [];
  }
}

export async function loadToolServerRegistry(
  sources: readonly ToolServerSource[] = defaultSources(),
): Promise<ToolServerRegistry> {
  const registry = new Map<string, ToolServerEntry>();
  const loaded = await Promise.all(sources.map(readSource));
  sources.forEach((source, index) => {
    for (const [name, config] of loaded[index]!) {
      const existing = registry.get(name);
      if (existing) {
        existing.owners.push(source.provider);
      } else {
        registry.set(name, { config, owners: [source.provider] });
      }
    }
  });
  return registry;
}

/** 워커 세션에 새로 붙일 서버와 붙일 수 없는 서버를 나눕니다. 이미 가진 서버는 양쪽에서 빠집니다. */
export function selectToolServers(input: {
  names: readonly string[];
  provider: string;
  supported: boolean;
  registry: ToolServerRegistry;
  existing: McpServers;
}): { attach: McpServers; missing: string[] } {
  const attach: McpServers = {};
  const missing: string[] = [];
  for (const name of input.names) {
    const entry = input.registry.get(name);
    if (input.existing[name] || entry?.owners.includes(input.provider)) {
      continue;
    }
    if (entry && input.supported) {
      attach[name] = entry.config;
    } else {
      missing.push(name);
    }
  }
  return { attach, missing };
}
