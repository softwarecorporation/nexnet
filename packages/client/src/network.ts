export type NetworkFetch = (url: string, options?: RequestInit) => Promise<Response>;

/** One client's complete service path, not a process-wide proxy switch. */
export interface ClientNetwork {
  readonly mode: "direct" | "private";
  readonly fetch: NetworkFetch;
  readonly webSocket: (url: string) => WebSocket;
}

export const directNetwork: ClientNetwork = Object.freeze({
  mode: "direct",
  fetch: (url, options) => globalThis.fetch(url, options),
  webSocket: (url) => new WebSocket(url),
} satisfies ClientNetwork);
