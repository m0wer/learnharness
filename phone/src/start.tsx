import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles.css";
import { PhoneApp } from "./phone-app";
import { registerServiceWorker } from "./register-sw";

export function start(pairingBundle: string | null) {
	createRoot(document.getElementById("root")!).render(<PhoneApp pairingBundle={pairingBundle} />);
	registerServiceWorker();
}
