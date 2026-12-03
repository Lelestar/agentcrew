import { defineConfig } from "vitest/config";

// Tests start git and fake CLIs: the default 5 s is too short on slow CI machines.
export default defineConfig({ test: { testTimeout: 30_000 } });
