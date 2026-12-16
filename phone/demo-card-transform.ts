const IFRAME_SHAPE = /(sandbox="allow-scripts"\s+)srcDoc=\{srcDoc\}/g;
const FRAME_PROPS = 'src={`${import.meta.env.BASE_URL}demo-frame.html`} onLoad={(event) => event.currentTarget.contentWindow?.postMessage({ type: "demo-load", html: srcDoc }, "*")}';

export function swapDemoIframe(code: string): string {
	const found = code.match(IFRAME_SHAPE)?.length ?? 0;
	if (found !== 1 || /sandbox="[^"]*allow-same-origin[^"]*"/.test(code)) {
		throw new Error(`phone build: components/artifacts/demo-card.tsx changed shape, expected exactly one sandbox="allow-scripts" iframe with srcDoc={srcDoc} and no allow-same-origin (found ${found}). Update phone/demo-card-transform.ts.`);
	}
	return code.replace(IFRAME_SHAPE, (_all, sandbox: string) => `${sandbox}${FRAME_PROPS}`);
}
