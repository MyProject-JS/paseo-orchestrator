# Orchestrator

Configure ranked fallback models per task category inside Paseo and let the main agent route delegated subagents against live provider availability, cached usage quotas, and recent failures.

## How it works

1. Open Settings > Plugins > Orchestrator to edit ranked candidates (provider, model, mode, and thinking level) for 27 preset categories in five groups: small chores (git push, file cleanup), writing, research, development, and images/video/3D. Use the built-in **Auto-Recommend (모델 자동 추천)** panel to scan live ready providers/models on your Paseo host and automatically generate cross-wallet fallback rankings (balanced, quality, or economy), or add your own custom categories at the bottom of the screen.
2. Enable orchestration per workspace using the composer pill toggle above the chat input (disabled by default on other workspaces).
3. Choose how the main agent delegates. **Active** (default) asks it to triage each request: handle design and synthesis itself, send routine chores to lighter models, and send specialized or review work to other models. **Manual** only applies the rankings when it decides to delegate.
4. When the main agent prepares to delegate work, it calls `resolve_orchestrator_route`, which evaluates configured rankings, provider availability, cached quota thresholds, and local GPU concurrency limits, then returns ready-to-use `create_agent` arguments and a worker guard prefix. You can also ask the agent to run `recommend_orchestrator_rankings` to inspect auto-recommended rankings for your currently available models.
5. Each category can also carry a harness: tool servers to attach to the worker (`toolServers`), a completion check the worker must report (`verification`: code, visual, sources, or a read-only audit), and `crossVendorReview`, which prefers a reviewer from a different vendor than the author. Failed or unverified work is retried on the next rank by passing the previous `routeId` as `retryOf`.
6. Models that fail three turns in a row, or hit a usage limit once, rest for a short cooldown while the next rank is used. This can be turned off, and results can be reset in Settings.
7. Other plugins on the same host can request the same routing through a local link (named pipe on Windows, socket file elsewhere). `paseo-studio` uses it, so quotas, recent failures, GPU slots, tool servers, and completion checks apply to its workers too.
8. Spawned workers appear in the native Subagents track and log a one-line routing summary row to the parent timeline.

## Data and limits

- Reads provider catalog and cached usage summaries from the local Paseo daemon without triggering manual Antigravity refreshes.
- Stores ranking preferences in Paseo host plugin settings (`orchestrator`).
- Reads MCP server definitions from the user-level Claude (`.claude.json`) and Antigravity (`mcp_config.json`) configuration. Only server names are stored in plugin settings or shown in the UI; launch details, including environment values, are passed only to worker sessions whose category enables that server.
- Keeps per-model success, failure, and cooldown records in memory only; they are cleared when the plugin reloads.
- Checks local file existence only for explicit `inputFiles` paths passed to `resolve_orchestrator_route`.
- Blocks recursive delegation from tagged worker agents via guard prefixes and hook checks.
