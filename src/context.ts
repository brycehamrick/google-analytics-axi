import { resolveConfig, type GaConfig } from "./lib/env.js";
import { createGaClient, type GaClient, type GaClientDeps } from "./api/client.js";

/**
 * Shared command context. Commands receive it lazily so `--help` and version
 * probing never construct a client or read credentials. Tests construct
 * their own with an injected fetch implementation or a fake client.
 */

export interface CommandContext {
  config: GaConfig;
  client: GaClient;
}

export function createCommandContext(deps: GaClientDeps = {}): CommandContext {
  const config = resolveConfig();
  const client = createGaClient(config, deps);
  return { config, client };
}

let cached: CommandContext | undefined;

export function getCommandContext(): CommandContext {
  cached ??= createCommandContext();
  return cached;
}
