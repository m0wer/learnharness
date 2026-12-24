import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { swapDemoIframe } from "../phone/demo-card-transform.ts";

const repo = path.resolve(import.meta.dirname, "..");
const BASE = "/learnharness/";
const demoCardSource = fs.readFileSync(path.join(repo, "components/artifacts/demo-card.tsx"), "utf8");

const replaceLast = (text: string, from: string, to: string) => {
	const at = text.lastIndexOf(from);
	return text.slice(0, at) + to + text.slice(at + from.length);
};

describe("phone demo iframe swap guard", () => {
	it("swaps the sandboxed srcDoc iframe for the isolated demo frame", () => {
		const swapped = swapDemoIframe(demoCardSource);
		assert.match(swapped, /sandbox="allow-scripts"\s+src=\{`\$\{import\.meta\.env\.BASE_URL\}demo-frame\.html`\}/);
		assert.match(swapped, /postMessage\(\{ type: "demo-load", html: srcDoc \}, "\*"\)/);
		assert.doesNotMatch(swapped, /\n\s+srcDoc=\{srcDoc\}/);
	});

	it("fails loudly when the upstream iframe changes shape", () => {
		assert.throws(() => swapDemoIframe(replaceLast(demoCardSource, "srcDoc={srcDoc}", "srcDoc={other}")), /changed shape/);
		assert.throws(() => swapDemoIframe(replaceLast(demoCardSource, 'sandbox="allow-scripts"', 'sandbox="allow-scripts allow-forms"')), /changed shape/);
		assert.throws(() => swapDemoIframe(replaceLast(demoCardSource, 'sandbox="allow-scripts"', 'sandbox="allow-scripts allow-same-origin"')), /changed shape/);
		assert.throws(() => swapDemoIframe(`${demoCardSource}\n${demoCardSource.slice(demoCardSource.indexOf("<iframe"))}`), /changed shape/);
		assert.throws(() => swapDemoIframe("export const x = 1;"), /changed shape/);
	});
});

const require = createRequire(import.meta.url);
const chromeCandidates = [
	process.env.LH_CHROME,
	...fs.globSync(path.join(os.homedir(), ".cache/puppeteer/chrome/*/chrome-linux64/chrome")).sort(),
].filter((p): p is string => !!p && fs.existsSync(p));
const chromePath = chromeCandidates.at(-1);
const puppeteerName = ["puppeteer", "puppeteer-core"].find((name) => { try { require.resolve(name); return true; } catch { return false; } });
const skip = !puppeteerName ? "puppeteer is not installed" : !chromePath ? "Chromium not found (set LH_CHROME)" : false;

type Frame = { evaluate<R>(fn: () => R | Promise<R>): Promise<R> };
type Page = Frame & {
	goto(url: string): Promise<unknown>;
	frames(): Frame[];
	mainFrame(): Frame;
	waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
	waitForFunction(fn: () => unknown, options?: { timeout?: number }): Promise<unknown>;
	$eval<R>(selector: string, fn: (el: Element) => R): Promise<R>;
	click(selector: string): Promise<void>;
	close(): Promise<void>;
};
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

describe("phone demo frame in Chromium", { skip }, () => {
	let out = "";
	let browser: Browser;
	let server: http.Server;
	let origin = "";
	const pings: string[] = [];

	before(async () => {
		out = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-demo-"));
		execFileSync(process.execPath, [path.join(repo, "node_modules/vite/bin/vite.js"), "build", "--config", "phone/test/vite.config.ts", "--outDir", out, "--emptyOutDir"], {
			cwd: repo, env: { ...process.env, NODE_ENV: "production", PHONE_BASE: BASE }, stdio: "pipe", timeout: 240_000,
		});
		const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
		server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://localhost");
			if (url.pathname === "/ping") { pings.push(url.pathname); res.end("pong"); return; }
			const file = path.join(out, url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : "missing");
			if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; res.end(); return; }
			res.setHeader("content-type", types[path.extname(file)] ?? "application/octet-stream");
			res.setHeader("access-control-allow-origin", "*");
			res.end(fs.readFileSync(file));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
		const puppeteer = (await import(puppeteerName!)).default as { launch(o: object): Promise<Browser> };
		browser = await puppeteer.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox"] });
	}, { timeout: 300_000 });

	after(async () => {
		await browser?.close();
		server?.close();
		fs.rmSync(out, { recursive: true, force: true });
	});

	const open = async (html: string) => {
		const page = await browser.newPage();
		await page.goto(`${origin}${BASE}test/demo-harness.html#${encodeURIComponent(html)}`);
		await page.waitForSelector('[data-testid="demo-preview"]:not([disabled])');
		await page.click('[data-testid="demo-preview"]');
		await page.waitForSelector('[data-testid="demo-iframe"]');
		return page;
	};
	const demoFrame = async (page: Page, ready: (dom: string) => boolean = () => true) => {
		await page.waitForFunction(() => document.querySelector("iframe") !== null);
		for (let attempt = 0; attempt < 100; attempt++) {
			const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
			const text = await frame?.evaluate(() => document.body?.innerText ?? "").catch(() => "");
			if (frame && text !== undefined && ready(text)) return { frame, text };
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error("demo frame did not render");
	};

	it("keeps script-src 'self' without unsafe-inline for the app document", async () => {
		const page = await open("<p>hi</p>");
		const csp = await page.$eval('meta[http-equiv="Content-Security-Policy"]', (el) => el.getAttribute("content")!);
		assert.match(csp, /script-src 'self';/);
		assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
		await page.close();
	});

	it("serves the demo frame with its own CSP and precaches it", () => {
		const frame = fs.readFileSync(path.join(out, "demo-frame.html"), "utf8");
		const csp = /Content-Security-Policy" content="([^"]+)"/.exec(frame)![1]!;
		assert.match(csp, /^default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: blob: data:;/);
		assert.match(csp, /connect-src 'none'/);
		assert.doesNotMatch(csp, /'self'/);
		assert.match(fs.readFileSync(path.join(out, "sw.js"), "utf8"), /"demo-frame\.html"/);
	});

	it("runs inline demo scripts inside the sandboxed frame", async () => {
		const page = await open('<!doctype html><body><div id="o">before</div><script>document.getElementById("o").textContent = "ran";</script></body>');
		const { text } = await demoFrame(page, (dom) => dom.includes("ran"));
		assert.equal(text.trim(), "ran");
		assert.equal(await page.$eval("iframe", (el) => el.getAttribute("sandbox")), "allow-scripts");
		assert.equal(await page.$eval("iframe", (el) => el.getAttribute("src")), `${BASE}demo-frame.html`);
		await page.close();
	});

	it("opens the demo in the transcript instead of the side panel, and closes it", async () => {
		const page = await open("<p>hi</p>");
		assert.equal(await page.evaluate(() => !!document.querySelector('[data-page-main-body] iframe') && document.querySelector<HTMLElement>("[data-right-panel]")!.hidden), true);
		await page.click('[data-testid="demo-close"]');
		await page.waitForFunction(() => !document.querySelector("iframe"));
		await page.click('[data-testid="demo-preview"]');
		await page.waitForSelector('[data-testid="demo-iframe"]');
		await page.close();
	});

	it("resizes the iframe from the demo-resize bridge message", async () => {
		const page = await open('<!doctype html><body style="margin:0"><div style="height:555px">tall</div></body>');
		await page.waitForFunction(() => (document.querySelector("iframe") as HTMLIFrameElement).style.height === "555px", { timeout: 10_000 });
		await page.close();
	});

	it("shows the error chip and sends the error to the teacher", async () => {
		const page = await open('<!doctype html><body><script>setTimeout(function () { throw new Error("boom"); }, 100)</script></body>');
		await page.waitForSelector('[data-testid="demo-error-chip"]', { timeout: 10_000 });
		assert.match(await page.$eval('[data-testid="demo-error-chip"]', (el) => el.textContent ?? ""), /boom/);
		await page.click('[data-testid="demo-error-send"]');
		const sent = await page.evaluate(() => (window as unknown as { sentToTeacher: string[] }).sentToTeacher);
		assert.match(sent[0]!, /threw an error: .*boom/);
		await page.close();
	});

	it("blocks network access and storage inside the demo", async () => {
		const html = `<!doctype html><body><div id="o"></div><script>
var o = document.getElementById("o"), out = [];
try { fetch("${origin}/ping").then(function () { out.push("fetch:ok"); }, function () { out.push("fetch:blocked"); }).then(done); } catch (e) { out.push("fetch:throws"); done(); }
try { var req = indexedDB.open("lh-phone"); req.onsuccess = function () { out.push("idb:open"); }; req.onerror = function () { out.push("idb:error"); }; } catch (e) { out.push("idb:throws"); }
function done() { setTimeout(function () { o.textContent = out.join(","); }, 200); }
</script></body>`;
		const page = await open(html);
		const { text } = await demoFrame(page, (dom) => dom.includes("fetch:"));
		assert.match(text, /fetch:blocked/);
		assert.match(text, /idb:(throws|error)/);
		assert.doesNotMatch(text, /idb:open/);
		assert.deepEqual(pings, []);
		await page.close();
	});
});
