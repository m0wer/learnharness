const BUILD_ID = "__BUILD_ID__";
const PRECACHE = "__PRECACHE__";
const CACHE_PREFIX = "lh-phone-";
const CACHE = CACHE_PREFIX + BUILD_ID;
const scope = new URL(self.registration.scope);
const indexUrl = new URL("index.html", scope).href;

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PRECACHE.map((path) => new URL(path, scope).href))));
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key)))),
	);
});

const handled = (url) => url.origin === scope.origin && url.pathname.startsWith(scope.pathname) && !url.pathname.slice(scope.pathname.length).split("/").includes("api");

async function fromCache(request) {
	const cache = await caches.open(CACHE);
	const hit = await cache.match(request);
	if (hit) return hit;
	const response = await fetch(request);
	if (response.ok) await cache.put(request, response.clone());
	return response;
}

self.addEventListener("fetch", (event) => {
	const { request } = event;
	const url = new URL(request.url);
	if (request.method !== "GET" || !handled(url)) return;
	if (request.mode === "navigate") {
		event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(request.url)) ?? (await cache.match(indexUrl)) ?? fetch(request)));
		return;
	}
	event.respondWith(fromCache(request));
});
