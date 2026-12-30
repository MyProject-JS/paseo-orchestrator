# Orchestrator

Configure ranked fallback models per task category inside Paseo and let the main agent route delegated subagents against live provider availability and cached usage quotas.

## How it works

1. Open Settings > Plugins > Orchestrator to edit ranked candidates (provider, model, mode, and thinking level) for 27 preset categories in five groups: small chores (git push, file cleanup), writing, research, development, and images/video/3D. Use the built-in **Auto-Recommend (모델 자동 추천)** panel to scan live ready providers/models on your Paseo host and automatically generate cross-wallet fallback rankings (balanced, quality, or economy), or add your own custom categories at the bottom of the screen.
2. Enable orchestration per workspace using the composer pill toggle above the chat input (disabled by default on other workspaces).
3. When the main agent prepares to delegate work, it calls `resolve_orchestrator_route`, which evaluates configured rankings, provider availability, cached quota thresholds, and local GPU concurrency limits, then returns ready-to-use `create_agent` arguments and a worker guard prefix. You can also ask the agent to run `recommend_orchestrator_rankings` to inspect auto-recommended rankings for your currently available models.
4. Spawned workers appear in the native Subagents track and log a one-line routing summary row to the parent timeline.

## Data and limits

- Reads provider catalog and cached usage summaries from the local Paseo daemon without triggering manual Antigravity refreshes.
- Stores ranking preferences in Paseo host plugin settings (`orchestrator`).
- Checks local file existence only for explicit `inputFiles` paths passed to `resolve_orchestrator_route`.
- Blocks recursive delegation from tagged worker agents via guard prefixes and hook checks.
