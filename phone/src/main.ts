import { takePairingFromLocation } from "./remote/pairing";

const pairingBundle = takePairingFromLocation();
const { start } = await import("./start");
start(pairingBundle);
