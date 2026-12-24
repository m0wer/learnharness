import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { swapDemoIframe } from "./demo-card-transform.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const pkg = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8")) as { version: string; homepage: string };
const rawBase = process.env.PHONE_BASE ?? "/";
const base = rawBase.endsWith("/") ? rawBase : `${rawBase}/`;

const shimmed = new Map([
	["components/sidebar.tsx", "src/shims/sidebar.tsx"],
	["components/plugins.tsx", "src/shims/plugins.tsx"],
	["components/settings/settings-dialog.tsx", "src/shims/settings-dialog.tsx"],
	["components/plugin-icon.tsx", "src/shims/plugin-icon.tsx"],
	["components/setup-dialog.tsx", "src/shims/setup-dialog.tsx"],
	["components/dictation-engines.ts", "src/shims/dictation-engines.ts"],
	["components/stats-bar.tsx", "src/shims/stats-bar.tsx"],
	["components/attach-files-button.tsx", "src/shims/attach-files-button.tsx"],
].map(([from, to]) => [path.join(repo, from!), path.join(here, to!)]));

const DEMO_CARD = path.join(repo, "components/artifacts/demo-card.tsx");
const DEMO_DOCK = path.join(repo, "components/dockable-page-widget.tsx");

const WORKLET_FILE = "worklets/pcm-capture.js";
const WORKLET_LITERAL = `"/${WORKLET_FILE}"`;

function rebaseWorklet(code: string): string {
	const found = code.split(WORKLET_LITERAL).length - 1;
	if (found !== 1) {
		throw new Error(`phone build: components/dictation.tsx changed shape, expected exactly one ${WORKLET_LITERAL} string (found ${found}). Update phone/vite.config.ts.`);
	}
	return code.replace(WORKLET_LITERAL, "`${import.meta.env.BASE_URL}" + WORKLET_FILE + "`");
}

const SHELL_MODULES = ["phone/src/main.ts", "phone/src/start.tsx", "phone/src/paired-app.tsx"];

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'";

function phoneShell(): Plugin {
	return {
		name: "phone-shell",
		enforce: "pre",
		async resolveId(source, importer, options) {
			if (!importer || !/^[@./]/.test(source)) return null;
			const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
			const from = importer.split("?")[0];
			const id = resolved?.id.split("?")[0];
			if (from === DEMO_CARD && id === DEMO_DOCK) return path.join(here, "src/inline-demo-dock.tsx");
			const shim = id && shimmed.get(id);
			return shim && shim !== from ? shim : null;
		},
		transform: {
			filter: { id: /components\/(?:artifacts\/demo-card|dictation)\.tsx$/ },
			handler: (code, id) => (id.endsWith("dictation.tsx") ? rebaseWorklet(code) : swapDemoIframe(code)),
		},
		transformIndexHtml: {
			order: "pre",
			handler: (html, ctx) => html.replace("<!--csp-->", !ctx.server ? `<meta http-equiv="Content-Security-Policy" content="${CSP}" />` : ""),
		},
		generateBundle(_, bundle) {
			const chunks = Object.values(bundle).filter((f) => f.type === "chunk");
			const byName = new Map(chunks.map((c) => [c.fileName, c]));
			const precache = new Set(["./", "index.html", "manifest.webmanifest", "demo-frame.html", "icons/icon-192.png", "icons/icon-512.png", WORKLET_FILE]);
			const needed = (file: string) => !/\.(woff|ttf)$/.test(file) || file.includes("cmunbx");
			const visit = (name: string) => {
				const chunk = byName.get(name);
				if (!chunk || precache.has(name)) return;
				precache.add(name);
				for (const dep of chunk.imports) visit(dep);
				for (const file of [...(chunk.viteMetadata?.importedCss ?? []), ...(chunk.viteMetadata?.importedAssets ?? [])]) if (needed(file)) precache.add(file);
			};
			for (const chunk of chunks) if (chunk.isEntry || SHELL_MODULES.some((m) => chunk.facadeModuleId?.endsWith(m))) visit(chunk.fileName);
			this.emitFile({ type: "asset", fileName: WORKLET_FILE, source: readFileSync(path.join(repo, "public", WORKLET_FILE)) });
			const hash = createHash("sha256");
			for (const name of Object.keys(bundle).sort()) {
				const file = bundle[name]!;
				hash.update(name).update(file.type === "chunk" ? file.code : file.source);
			}
			const source = readFileSync(path.join(here, "src/sw.js"), "utf8")
				.replace("__BUILD_ID__", hash.digest("hex").slice(0, 12))
				.replace('"__PRECACHE__"', JSON.stringify([...precache]));
			this.emitFile({ type: "asset", fileName: "sw.js", source });
			for (const icon of ["icon-192.png", "icon-512.png"]) {
				this.emitFile({ type: "asset", fileName: `icons/${icon}`, source: readFileSync(path.join(repo, "public/icons", icon)) });
			}
		},
	};
}

export default defineConfig(({ command }) => ({
	root: here,
	base,
	publicDir: path.join(here, "public"),
	plugins: [phoneShell(), react(), tailwind()],
	resolve: {
		alias: [
			{ find: /^@\//, replacement: repo + "/" },
			{ find: "next/navigation", replacement: path.join(here, "src/shims/navigation.tsx") },
			{ find: "next/link", replacement: path.join(here, "src/shims/link.tsx") },
			{ find: "/fonts/cmunbx.ttf", replacement: path.join(repo, "public/fonts/cmunbx.ttf") },
		],
		dedupe: ["react", "react-dom"],
	},
	define: {
		"process.env.LH_VERSION": JSON.stringify(pkg.version),
		"process.env.LH_HOMEPAGE": JSON.stringify(pkg.homepage),
		"process.env.NODE_ENV": JSON.stringify(command === "build" ? "production" : "development"),
	},
	server: { host: "127.0.0.1", port: 5199, fs: { allow: [repo] } },
	build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
}));
