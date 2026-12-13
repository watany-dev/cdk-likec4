import type { UserConfig } from "./core/config.js";

export type { Confidence, UserConfig } from "./core/config.js";

/** Gives `cdk-likec4.config.ts` its type; returns `config` as it is. */
export function defineConfig(config: UserConfig): UserConfig {
  return config;
}
