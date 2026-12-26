import { createSignal, onCleanup } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { createTextAttributes } from "@opentui/core";
import { generateIdentity, connectDev, disconnectDev } from "../dev-client";
import { navigate, identity, connProblem } from "../state";
import { theme } from "../theme";

export function LoginScreen() {
  const chainMode = process.env.NEXNET_CHAIN_ENDPOINT !== undefined || process.env.NEXNET_CHAIN_GENESIS !== undefined;
  const [relay, setRelay] = createSignal(process.env.NEXNET_RELAY_URL ?? "ws://localhost:4000");
  const [mode, setMode] = createSignal<"idle" | "generating" | "connecting">("idle");
  const [selectedItem, setSelectedItem] = createSignal(0);
  const [error, setError] = createSignal<string | null>(null);

  const items = chainMode ? ["Sign in with wallet-approved SSH key"] : ["Generate new development identity", "Connect"];
  onCleanup(() => {
    if (mode() === "connecting") disconnectDev();
  });

  async function connect() {
    setMode("connecting");
    setError(null);
    try {
      await connectDev(relay());
      setMode("idle");
      navigate("chatList");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Sign-in failed");
      setMode("idle");
    }
  }

  useKeyboard((key) => {
    if (mode() !== "idle") return;
    if (key.name === "up") setSelectedItem((i) => Math.max(0, i - 1));
    if (key.name === "down") setSelectedItem((i) => Math.min(items.length - 1, i + 1));
    if (key.name === "return" || key.name === "enter") {
      if (chainMode) {
        void connect();
      } else if (selectedItem() === 0) {
        setMode("generating");
        generateIdentity();
        setMode("idle");
      } else if (selectedItem() === 1 && identity()) {
        void connect();
      }
    }
  });

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" alignItems="center" paddingTop={1} flexGrow={1}>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {"  _   _      _ _ _       "}
        </text>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {" | \\ | |    | (_) |      "}
        </text>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {" |  \\| | ___| |_| |_ ___ "}
        </text>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {" | . ` |/ _ \\ | | __/ _ \\"}
        </text>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {" | |\\  |  __/ | | ||  __/"}
        </text>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          {" \\_| \\_/\\___|_|_|\\__\\___|"}
        </text>

        <text fg={theme.textDim}> peer-to-peer chat · v0.1</text>

        <text> </text>

        {identity() ? (
          <text fg={theme.success}>{`✓ Identity: ${identity()!.publicKeyHex.slice(0, 16)}…`}</text>
        ) : (
          <text fg={theme.textDim}>
            {chainMode
              ? "Your wallet keeps the root key. This client signs in with an approved credential."
              : "No development identity generated yet."}
          </text>
        )}

        <text> </text>

        {items.map((item, i) => (
          <text fg={selectedItem() === i ? theme.textBright : theme.text}>
            {`${selectedItem() === i ? "▸" : " "} ${item}`}
          </text>
        ))}

        <text> </text>

        <box flexDirection="row" alignItems="center" height={1} flexShrink={0}>
          <text fg={theme.textDim}>Relay: </text>
          <input
            value={relay()}
            onChange={(v: string) => setRelay(v)}
            placeholder="ws://host:port"
            width={30}
            backgroundColor={theme.inputBg}
            focusedBackgroundColor={theme.inputFocused}
            textColor={theme.text}
            cursorColor={theme.accent}
          />
        </box>

        {process.env.NEXNET_TOR_PROXY !== undefined && (
          <box flexDirection="column" flexShrink={0}>
            <text fg={theme.textDim}>Route: local Tor proxy</text>
            <text fg={theme.textDim}>No direct fallback or file transfers.</text>
          </box>
        )}
        {chainMode && (
          <text fg={theme.textDim}>
            Public room posts are permanent blockchain records. Private DMs stay encrypted and off-chain.
          </text>
        )}
        {mode() === "connecting" && <text fg={theme.warning}>Authorizing device and connecting…</text>}
        {(error() ?? connProblem()) && <text fg={theme.warning}>{error() ?? connProblem()}</text>}
      </box>

      <box
        flexDirection="row"
        justifyContent="center"
        backgroundColor={theme.statusBg}
        paddingLeft={1}
        paddingRight={1}
      >
        <text fg={theme.textDim}>↑↓ navigate · Enter select · Ctrl+C quit</text>
      </box>
    </box>
  );
}
