import { createSignal, onCleanup, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { createTextAttributes } from "@opentui/core";
import { blockDiscoveryIdentity, requestRandomMatch } from "../dev-client";
import { navigate, routingMode, setActivePeer, type DiscoveredUser } from "../state";
import { theme, hexToShort } from "../theme";
import { StatusBar } from "../components/status-bar";

type Status =
  | { kind: "ready" | "error"; message: string }
  | { kind: "busy"; action: "Finding a match" | "Blocking" }
  | { kind: "blockError"; person: DiscoveredUser; message: string }
  | { kind: "match" | "confirmBlock"; person: DiscoveredUser };

export function RandomMatchScreen() {
  const [status, setStatus] = createSignal<Status>({
    kind: "ready",
    message: "Enter requests a match using your public profile. Nothing is sent automatically.",
  });
  const recent: string[] = [];
  let mounted = true;
  onCleanup(() => {
    mounted = false;
  });

  async function find() {
    setStatus({ kind: "busy", action: "Finding a match" });
    try {
      const person = await requestRandomMatch(recent);
      if (!mounted) return;
      if (person) {
        recent.push(person.identityHex);
        if (recent.length > 256) recent.shift();
        setStatus({ kind: "match", person });
      } else {
        setStatus({ kind: "ready", message: "No eligible person is online. Enter tries again when you are ready." });
      }
    } catch (error) {
      if (mounted)
        setStatus({ kind: "error", message: error instanceof Error ? error.message : "Matching is unavailable." });
    }
  }

  async function block(person: DiscoveredUser) {
    setStatus({ kind: "busy", action: "Blocking" });
    try {
      await blockDiscoveryIdentity(person.identityHex);
      if (mounted)
        setStatus({ kind: "ready", message: "Excluded from matching on this service. Enter finds someone else." });
    } catch (error) {
      if (mounted)
        setStatus({
          kind: "blockError",
          person,
          message: `${error instanceof Error ? error.message : "The block was not confirmed."} B retries; N skips.`,
        });
    }
  }

  useKeyboard((key) => {
    const current = status();
    key.preventDefault();
    if (current.kind === "confirmBlock") {
      if (key.name === "y") void block(current.person);
      else if (key.name === "n" || key.name === "escape") setStatus({ kind: "match", person: current.person });
      return;
    }
    if (key.name === "escape") {
      navigate("chatList");
      return;
    }
    if (current.kind === "busy") return;
    if (key.name === "p") {
      navigate("profile");
      return;
    }
    if (current.kind === "match" || current.kind === "blockError") {
      if (key.name === "b") setStatus({ kind: "confirmBlock", person: current.person });
      else if (key.name === "n") void find();
      else if (key.name === "return" || key.name === "enter") {
        setActivePeer(current.person.identityHex);
        navigate("dm");
      }
    } else if (key.name === "return" || key.name === "enter") void find();
  });

  const person = () => {
    const value = status();
    return value.kind === "match" || value.kind === "confirmBlock" || value.kind === "blockError"
      ? value.person
      : undefined;
  };
  const message = () => {
    const value = status();
    switch (value.kind) {
      case "ready":
      case "error":
      case "blockError":
        return value.message;
      case "busy":
        return `${value.action}…`;
      case "match":
        return "Enter opens a private DM. N skips. B excludes this person from future matches.";
      case "confirmBlock":
        return "Exclude this person from matching on this service? Y confirms; N cancels. This does not block incoming DMs.";
    }
  };

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" flexShrink={0} backgroundColor={theme.headerBg} paddingLeft={1} paddingRight={1}>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          Private random match
        </text>
        <text fg={theme.textDim}>Esc back · P public profile</text>
      </box>
      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1} paddingTop={1}>
        <text fg={theme.textDim}>
          {routingMode() === "private"
            ? "Route: local Tor proxy"
            : "Private route required. Sign in with NEXNET_TOR_PROXY configured."}
        </text>
        <text fg={theme.textDim}>Matching shares your public interests and languages with the discovery service.</text>
        <text> </text>
        <Show when={person()}>
          {(matched) => (
            <box flexDirection="column" flexShrink={0}>
              <text fg={theme.textBright}>{matched().username}</text>
              <text fg={theme.textDim}>{hexToShort(matched().identityHex)}</text>
              <text fg={theme.text}>{matched().bio}</text>
              <text fg={theme.accent}>{matched().interests.join(", ")}</text>
              <text fg={theme.textDim}>Insufficient reputation evidence</text>
              <text fg={theme.textDim}>Not an adverse rating.</text>
              <text> </text>
            </box>
          )}
        </Show>
        <text
          fg={
            status().kind === "error" || status().kind === "blockError"
              ? theme.error
              : status().kind === "confirmBlock"
                ? theme.warning
                : theme.text
          }
        >
          {message()}
        </text>
      </box>
      <StatusBar />
    </box>
  );
}
