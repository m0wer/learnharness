import { createContext, useContext, type ReactNode } from "react";
import type { PluginFrontendModule } from "@/src/core";
import type { PluginFrontendManager, PluginMount, PluginSnapshot } from "@/components/plugin-manager";
import type { createPluginUiStore } from "@/components/plugin-ui-host";

const NONE: PluginSnapshot = { plugins: [], codeBlocks: [], toolRenderers: [], directory: "", conflicts: [], loading: false, refreshing: false };
const PluginsContext = createContext<{ manager: PluginFrontendManager | null; snapshot: PluginSnapshot; uiStore: ReturnType<typeof createPluginUiStore> | null }>({ manager: null, snapshot: NONE, uiStore: null });

export function PluginsProvider({ children }: { children: ReactNode }) { return <>{children}</>; }
export function usePlugins() { return useContext(PluginsContext); }
export function PluginWidgets() { return null; }
export function PluginMountPoint(_props: { pluginId: string; mount: PluginMount; label: string }) { return null; }
export async function importPluginModule(_url: string): Promise<PluginFrontendModule> { throw new Error("Plugins are not available on the phone"); }
