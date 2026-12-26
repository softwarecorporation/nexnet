import { z } from "zod";
import { chainFromEnv } from "@nexnet/chain";
import { ethereumWallet, RoomSession, type EthereumProvider } from "@nexnet/rooms";
import { createChainBridge, type ChainBridge } from "./chain.js";

interface Provider extends EthereumProvider {
  on?(event: string, handler: () => void): void;
  removeListener?(event: string, handler: () => void): void;
}
const providerSchema = z.custom<Provider>(
  (value): value is Provider =>
    typeof value === "object" &&
    value !== null &&
    "request" in value &&
    typeof value.request === "function" &&
    (!("on" in value) || typeof value.on === "function") &&
    (!("removeListener" in value) || typeof value.removeListener === "function"),
);
const announcement = z.object({
  info: z.object({ uuid: z.string().uuid(), name: z.string().min(1).max(80) }),
  provider: providerSchema,
});

/** Browser host for the serial terminal. No gateway tokens or browser-held account keys. */
export async function createBrowserChainBridge(
  options: { url: string; genesis: string },
  send: (frame: string) => void,
): Promise<ChainBridge> {
  const chain = chainFromEnv({ NEXNET_CHAIN_ENDPOINT: options.url, NEXNET_CHAIN_GENESIS: options.genesis });
  if (!chain) throw new Error("Missing pinned Nexnet chain configuration");
  const providers = new Map<string, Provider>();
  const ids = new Set<string>();
  let selected: Provider | null = null;
  let generation = 0;
  let closed = false;
  const changed = () => bridge.disconnect();
  function unselect(): void {
    generation++;
    for (const event of ["accountsChanged", "chainChanged", "disconnect"]) selected?.removeListener?.(event, changed);
    selected = null;
  }
  const bridge = createChainBridge(
    {
      chain,
      methods: () => [...providers.keys()],
      onDisconnect: unselect,
      async connect(method, signal) {
        const provider = providers.get(method);
        if (!provider) throw new Error("Select an available browser wallet");
        unselect();
        const version = generation;
        const wallet = await ethereumWallet(provider);
        if (closed || version !== generation) throw new Error("Wallet connection cancelled");
        selected = provider;
        for (const event of ["accountsChanged", "chainChanged", "disconnect"]) provider.on?.(event, changed);
        return {
          session: await RoomSession.connect(chain, wallet, signal),
          walletAddress: wallet.account.kind === "ethereum" ? wallet.account.address : wallet.account.publicKey,
        };
      },
      copyIdentity: (identity) => navigator.clipboard.writeText(identity),
      forgetLegacy: () =>
        new Promise<void>((resolve, reject) => {
          const deletion = indexedDB.deleteDatabase("nexnet");
          deletion.onsuccess = () => resolve();
          deletion.onerror = () => reject(deletion.error);
          deletion.onblocked = () => reject(new Error("Close other Nexnet tabs, then retry removing legacy data"));
        }),
    },
    send,
  );
  const announced = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const parsed = announcement.safeParse(event.detail);
    if (!parsed.success || ids.has(parsed.data.info.uuid)) return;
    const { info, provider } = parsed.data;
    ids.add(info.uuid);
    let label = info.name;
    for (let suffix = 2; providers.has(label); suffix++) label = `${info.name} (${suffix})`;
    providers.set(label, provider);
  };
  window.addEventListener("eip6963:announceProvider", announced);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (!providers.size && "ethereum" in window) {
    const fallback = providerSchema.safeParse(window.ethereum);
    if (fallback.success) providers.set("Browser wallet", fallback.data);
  }
  return {
    feed: (bytes) => bridge.feed(bytes),
    refresh: () => bridge.refresh(),
    drain: () => bridge.drain(),
    disconnect: () => bridge.disconnect(),
    close() {
      closed = true;
      window.removeEventListener("eip6963:announceProvider", announced);
      bridge.close();
    },
  };
}
