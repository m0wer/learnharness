import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "../vite.config.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig((env) => mergeConfig(base(env) as object, {
	build: { rollupOptions: { input: path.join(here, "demo-harness.html") } },
}));
