import { createSignal, For, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { createTextAttributes } from "@opentui/core";
import {
  conversations,
  identity,
  rooms,
  setActivePeer,
  setActiveRoom,
  navigate,
  type Conversation,
  type Room,
} from "../state";
import { theme, formatTime, truncate } from "../theme";
import { StatusBar } from "../components/status-bar";
import { disconnectDev } from "../dev-client";

export function ChatListScreen() {
  const [selected, setSelected] = createSignal(0);

  // Flatten selectable items (DMs then rooms)
  function selectableItems() {
    const result: Array<{ kind: "dm"; conv: Conversation } | { kind: "room"; room: Room }> = [];
    for (const c of conversations()) result.push({ kind: "dm", conv: c });
    for (const r of rooms()) result.push({ kind: "room", room: r });
    return result;
  }

  useKeyboard((key) => {
    if (["o", "n", "p", "r"].includes(key.name)) key.preventDefault();
    if (key.name === "o") {
      void disconnectDev();
      return;
    }
    if (key.name === "n") {
      navigate("discover");
      return;
    }
    if (key.name === "p") {
      navigate("profile");
      return;
    }
    if (key.name === "r") {
      navigate("randomMatch");
      return;
    }
    const items = selectableItems();
    if (key.name === "h" && identity()?.kind === "chain") {
      key.preventDefault();
      const item = items[selected()];
      setActivePeer(item?.kind === "dm" ? item.conv.peerHex : null);
      navigate("history");
      return;
    }
    if (items.length === 0) return;

    if (key.name === "up") setSelected((i) => Math.max(0, i - 1));
    if (key.name === "down") setSelected((i) => Math.min(items.length - 1, i + 1));
    if (key.name === "return" || key.name === "enter") {
      const item = items[selected()];
      if (!item) return;
      if (item.kind === "dm") {
        setActivePeer(item.conv.peerHex);
        navigate("dm");
      } else {
        setActiveRoom(item.room.id);
        navigate("room");
      }
    }
  });

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" flexShrink={0} backgroundColor={theme.headerBg} paddingLeft={1} paddingRight={1}>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          Nexnet — chat list
        </text>
        <text fg={theme.textDim}>n discover · p profile · o sign out</text>
        <text fg={theme.textDim}>r private random match</text>
        <Show when={identity()?.kind === "chain"}>
          <text fg={theme.textDim}>h transfer DM history</text>
        </Show>
        <text fg={theme.textDim}>Up/down choose · Enter opens</text>
      </box>

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1} paddingTop={1}>
        <Show when={conversations().length > 0}>
          <text fg={theme.textDim} attributes={createTextAttributes({ bold: true })}>
            Direct Messages
          </text>
          <For each={conversations()}>
            {(conv, idx) => {
              const isSel = () => idx() === selected();
              const lastMsg = () => conv.messages[conv.messages.length - 1];
              return (
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={isSel() ? theme.textBright : theme.text}>
                    {`${isSel() ? "▸" : " "} ${conv.online ? "●" : "○"} ${truncate(conv.peerName, 20)} ${lastMsg() ? truncate(lastMsg()!.text, 36) : "no messages"}`}
                  </text>
                  <text fg={theme.textDim}>{lastMsg() ? formatTime(lastMsg()!.createdAt) : ""}</text>
                </box>
              );
            }}
          </For>
        </Show>

        <Show when={rooms().length > 0}>
          <text fg={theme.textDim} attributes={createTextAttributes({ bold: true })}>
            Rooms
          </text>
          <For each={rooms()}>
            {(room, idx) => {
              const offset = () => conversations().length;
              const isSel = () => idx() + offset() === selected();
              return (
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={isSel() ? theme.textBright : theme.text}>
                    {`${isSel() ? "▸" : " "} # ${room.name} (${room.memberCount})`}
                  </text>
                </box>
              );
            }}
          </For>
        </Show>

        <Show when={conversations().length === 0 && rooms().length === 0}>
          <text fg={theme.textDim}>No conversations yet. Press n to find users.</text>
        </Show>
      </box>

      <StatusBar />
    </box>
  );
}
