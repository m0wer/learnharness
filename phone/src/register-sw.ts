/// <reference types="vite/client" />

export function registerServiceWorker() {
	if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
	const register = () => { navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch(() => {}); };
	if (document.readyState === "complete") register();
	else addEventListener("load", register, { once: true });
}
