import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { phoneGateway } from "../scripts/phone.ts";

async function listen(t: TestContext, server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.close(); });
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	return addr.port;
}

const origin = "https://tutor.example.test";
async function setup(t: TestContext) {
	let time = 0;
	const local = await listen(t, createServer((req, res) => {
		res.setHeader("Set-Cookie", "unrelated=secret");
		res.end(JSON.stringify({ headers: req.headers, url: req.url }));
	}));
	const { server, link } = phoneGateway(origin, local, () => time);
	const port = await listen(t, server);
	function send(path: string, method: string, headers: Record<string, string> = {}) {
		return new Promise<{ status: number; body: string; cookies?: string[] }>((resolve, reject) => {
			request({ hostname: "127.0.0.1", port, path, method, headers: { host: new URL(origin).host, ...headers } }, res => {
				let body = "";
				res.setEncoding("utf8").on("data", chunk => { body += chunk; });
				res.on("end", () => resolve({ status: res.statusCode!, body, cookies: res.headers["set-cookie"] }));
			}).on("error", reject).end();
		});
	}
	return { send, token: new URL(link).hash.slice(1), advance: (ms: number) => { time += ms; } };
}

test("the private bridge pairs once, requires the paired browser on every path and expires", async t => {
	const { send, token, advance } = await setup(t);
	const invite = { origin, "x-pair-invite": token };
	for (const url of ["/", "/tutor", "/api/chats", "/_next/static/test"]) assert.equal((await send(url, "GET")).status, 403);
	const manifest = await send("/manifest.webmanifest", "GET");
	assert.equal(manifest.status, 200);
	assert.equal(JSON.parse(manifest.body).start_url, "/tutor");
	assert.equal((await send("/manifest.webmanifest", "POST", { origin })).status, 403);
	assert.equal((await send("/pair", "GET")).body.includes(token), false);
	assert.equal((await send("/pair", "POST", { ...invite, origin: "https://other.example.test" })).status, 403);
	assert.equal((await send("/pair", "POST", { origin, "x-pair-invite": "invalid" })).status, 403);
	const paired = await send("/pair", "POST", invite);
	assert.equal(paired.status, 204);
	assert.equal((await send("/pair", "POST", invite)).status, 403);
	const value = paired.cookies![0]!;
	assert.match(value, /^__Host-lh-phone=.+; Secure; HttpOnly; SameSite=Strict; Path=\//);
	const cookie = value.split(";")[0]!;
	assert.equal((await send("/tutor", "GET", { cookie, host: "wrong.example.test" })).status, 403);
	assert.equal((await send("/api/chats", "POST", { cookie })).status, 403);
	const reply = await send("/api/chats?a=b", "POST", {
		cookie, origin, authorization: "fixture", "x-learnharness-desktop": "fixture", "x-learnharness-subscriptions": "1",
	});
	assert.equal(reply.status, 200);
	assert.equal(reply.cookies, undefined);
	const forwarded = JSON.parse(reply.body);
	assert.equal(forwarded.url, "/api/chats?a=b");
	assert.equal(forwarded.headers.cookie, undefined);
	assert.equal(forwarded.headers.authorization, undefined);
	assert.equal(forwarded.headers["x-learnharness-desktop"], undefined);
	assert.equal(forwarded.headers["x-learnharness-subscriptions"], "1");
	assert.equal(forwarded.headers["x-forwarded-proto"], "https");
	advance(7 * 86400_000);
	assert.equal((await send("/tutor", "GET", { cookie })).status, 403);
});

test("invites expire after ten minutes and require an HTTPS origin", async t => {
	assert.throws(() => phoneGateway("http://tutor.example.test", 3000));
	assert.throws(() => phoneGateway("https://tutor.example.test/unexpected", 3000));
	const { send, token, advance } = await setup(t);
	advance(600_000);
	assert.equal((await send("/pair", "POST", { origin, "x-pair-invite": token })).status, 403);
});
