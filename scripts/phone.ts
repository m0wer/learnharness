import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import manifest from "../app/manifest.ts";

const cookie = "__Host-lh-phone";
const lifetime = 7 * 24 * 60 * 60;
const secret = () => randomBytes(32).toString("base64url");
function matches(expected: string, value: string | undefined) {
	if (!value || !expected || value.length !== expected.length) return false;
	return timingSafeEqual(Buffer.from(expected), Buffer.from(value, "latin1"));
}

const pairScript = `
const invite = location.hash.slice(1);
history.replaceState(null, "", "/pair");
const button = document.querySelector("button");
button.onclick = async () => {
  button.disabled = true;
  try {
    const result = await fetch("/pair", { method: "POST", headers: { "X-Pair-Invite": invite } });
    if (result.ok) return location.replace("/tutor");
  } catch {}
  button.textContent = "Pairing failed. Open a fresh invite.";
};`;

export function phoneGateway(origin: string, port: number, now = Date.now) {
	const url = new URL(origin);
	if (url.protocol !== "https:" || url.origin !== origin || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("Provide an HTTPS origin without a trailing slash and a valid local port.");
	}
	let invite = secret();
	const deadline = now() + 10 * 60_000;
	let session = "";
	let expires = 0;
	const server = createServer((req, res) => {
		const refuse = () => {
			res.writeHead(403, { "Cache-Control": "no-store" });
			res.end("Pair this browser with LearnHarness using a fresh invite from the host.");
		};
		const { headers, method, url: path } = req;
		if (headers.host !== url.host || !path?.startsWith("/") || path.startsWith("//")) return refuse();
		const read = method === "GET" || method === "HEAD";
		if ((!read || headers.origin) && headers.origin !== origin) return refuse();
		if (read && path === "/manifest.webmanifest") {
			res.writeHead(200, { "Content-Type": "application/manifest+json" });
			res.end(JSON.stringify(manifest()));
			return;
		}
		if (path === "/pair") {
			res.setHeader("Cache-Control", "no-store");
			if (method === "GET") {
				const nonce = secret();
				res.setHeader("Content-Type", "text/html; charset=utf-8");
				res.setHeader("Referrer-Policy", "no-referrer");
				res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`);
				res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>LearnHarness</title><h1>Pair with LearnHarness</h1><p>This browser will have full access to the host's learning sessions, settings and agent for seven days. Only pair your own device.</p><button>Pair this phone</button><script nonce="${nonce}">${pairScript}</script>`);
				return;
			}
			const token = headers["x-pair-invite"];
			if (method !== "POST" || typeof token !== "string" || now() >= deadline || !matches(invite, token)) return refuse();
			invite = "";
			session = secret();
			expires = now() + lifetime * 1000;
			res.writeHead(204, { "Set-Cookie": `${cookie}=${session}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}` });
			res.end();
			return;
		}
		const credential = headers.cookie?.split(/;\s*/).find(part => part.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
		if (now() >= expires || !matches(session, credential)) return refuse();
		const upstreamHeaders = { ...headers };
		for (const name of Object.keys(upstreamHeaders)) {
			if (/^(?:cookie$|authorization$|connection$|upgrade$|proxy-|forwarded$|x-forwarded-|x-pair-|x-learnharness-desktop$|tailscale-)/i.test(name)) delete upstreamHeaders[name];
		}
		upstreamHeaders["x-forwarded-proto"] = "https";
		const upstream = request({ hostname: "127.0.0.1", port, method, path, headers: upstreamHeaders }, response => {
			delete response.headers["set-cookie"];
			response.headers["cache-control"] = "private, no-store";
			response.headers["x-frame-options"] = "SAMEORIGIN";
			res.writeHead(response.statusCode ?? 502, response.headers);
			response.on("error", () => res.destroy());
			response.pipe(res);
		});
		res.on("close", () => upstream.destroy());
		upstream.on("error", () => {
			if (res.headersSent) return res.destroy();
			res.writeHead(502);
			res.end("LearnHarness is unavailable.");
		});
		req.pipe(upstream);
	});
	return { server, link: `${origin}/pair#${invite}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const origin = process.argv[2];
	if (!origin || !process.stdout.isTTY) throw new Error("Run in a private terminal with your Tailscale HTTPS origin as the first argument.");
	const { server, link } = phoneGateway(origin, Number(process.env.PORT ?? 3000));
	server.listen(3939, "127.0.0.1", () => {
		console.log("Private single-use LearnHarness invite, valid for ten minutes. Stop this process to revoke access.");
		console.log(link);
		const qr = spawnSync("qrencode", ["-t", "ANSIUTF8"], { input: link, encoding: "utf8" });
		if (qr.status === 0) console.log(qr.stdout);
	});
}
