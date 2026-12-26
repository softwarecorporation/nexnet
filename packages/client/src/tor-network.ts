import type { ClientNetwork } from "./network.js";

/** Bun-only adapter to a locally operated Tor HTTPTunnelPort. Never starts or downloads Tor. */
export function createTorNetwork(proxyUrl: string): ClientNetwork {
  if (typeof Bun === "undefined" || Bun.semver.order(Bun.version, "1.4.4") < 0)
    throw new Error("Private routing requires Bun 1.4.4 or newer");
  // lib.dom hides Bun's constructor overload; the runtime version check above is mandatory.
  const Socket = WebSocket as typeof WebSocket & {
    new (url: string, options: Bun.WebSocketOptions): WebSocket;
  };
  const url = new URL(proxyUrl);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Use a loopback Tor HTTP tunnel URL, such as http://127.0.0.1:9080");

  const isolation = crypto.randomUUID();
  const proxy = {
    url: url.origin,
    // Bun otherwise applies NO_PROXY even to an explicitly selected proxy.
    respectNoProxy: false,
    headers: { "Proxy-Authorization": `Basic ${btoa(`tor:${isolation}`)}` },
  };
  function endpoint(value: string, protocol: "https:" | "wss:"): URL {
    const target = new URL(value);
    if (target.protocol !== protocol || target.username || target.password || target.hash)
      throw new Error(
        `Private routing requires ${protocol === "https:" ? "HTTPS" : "WSS"} endpoints without credentials`,
      );
    return target;
  }
  return Object.freeze({
    mode: "private",
    fetch: (value, options) => {
      const target = endpoint(value, "https:");
      const request = new Request(target, { ...options, credentials: "omit", redirect: "error" });
      return globalThis.fetch(request, { proxy });
    },
    webSocket: (value) => {
      const target = endpoint(value, "wss:");
      if (process.env.NO_PROXY?.trim() || process.env.no_proxy?.trim())
        throw new Error(
          "Private WebSockets require NO_PROXY and no_proxy to be unset; Bun can bypass the proxy otherwise",
        );
      return new Socket(target.href, { proxy });
    },
  } satisfies ClientNetwork);
}
