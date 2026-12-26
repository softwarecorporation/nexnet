import { createSignal, For, Show, onCleanup } from "solid-js";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { createTextAttributes } from "@opentui/core";
import { discoveredUsers, setDiscoveredUsers, navigate, setActivePeer } from "../state";
import { searchDiscovery } from "../dev-client";
import { theme, hexToShort, truncate } from "../theme";
import { StatusBar } from "../components/status-bar";

export function DiscoverScreen() {
  const [selected, setSelected] = createSignal(0);
  const [filterText, setFilterText] = createSignal("");
  const [searchFocused, setSearchFocused] = createSignal(true);
  const [loading, setLoading] = createSignal(false);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [searched, setSearched] = createSignal(false);
  const dimensions = useTerminalDimensions();
  const pageSize = () => Math.max(1, Math.floor((dimensions().height - 11) / 5));
  const pageStart = () => Math.floor(selected() / pageSize()) * pageSize();
  const visibleUsers = () => discoveredUsers().slice(pageStart(), pageStart() + pageSize());
  let generation = 0;
  onCleanup(() => {
    generation++;
  });

  async function search(value: string) {
    const query = value.trim();
    if (!query || loading()) return;
    const attempt = ++generation;
    setProblem(null);
    setLoading(true);
    try {
      const language = query.startsWith("lang:");
      const users = await searchDiscovery({
        by: language ? "language" : "interest",
        value: language ? query.slice(5).trim() : query,
      });
      if (attempt !== generation) return;
      setDiscoveredUsers(users);
      setSearched(true);
      setSelected(0);
      if (users.length) setSearchFocused(false);
    } catch (error) {
      if (attempt !== generation) return;
      setDiscoveredUsers([]);
      setProblem(error instanceof Error ? error.message : "Search failed. Press Enter to retry.");
    } finally {
      if (attempt === generation) setLoading(false);
    }
  }

  useKeyboard((key) => {
    const items = discoveredUsers();
    if (key.name === "escape") {
      navigate("chatList");
      return;
    }
    if (key.name === "tab") {
      setSearchFocused((focused) => !focused);
      return;
    }
    if (searchFocused() || loading()) return;
    if (key.name === "up") setSelected((i) => Math.max(0, i - 1));
    if (key.name === "down") setSelected((i) => Math.max(0, Math.min(items.length - 1, i + 1)));
    if (key.name === "return" || key.name === "enter") {
      const user = items[selected()];
      if (user) {
        setActivePeer(user.identityHex);
        navigate("dm");
      }
    }
  });

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" flexShrink={0} backgroundColor={theme.headerBg} paddingLeft={1} paddingRight={1}>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          Discover
        </text>
        <text fg={theme.textDim}>Esc back · Tab field/results</text>
      </box>

      <box
        flexDirection="row"
        flexShrink={0}
        height={2}
        alignItems="center"
        paddingLeft={1}
        paddingRight={1}
        paddingTop={1}
      >
        <text fg={theme.textDim}>Search: </text>
        <input
          placeholder="software.rust or lang:en"
          value={filterText()}
          focused={searchFocused()}
          onInput={(v: string) => {
            setFilterText(v);
            setSelected(0);
          }}
          on:enter={(value: string) => {
            void search(value);
          }}
          flexGrow={1}
          minWidth={0}
          maxLength={40}
          backgroundColor={theme.inputBg}
          focusedBackgroundColor={theme.inputFocused}
          textColor={theme.text}
          cursorColor={theme.accent}
        />
      </box>

      <box flexDirection="column" flexShrink={0} paddingLeft={1} paddingRight={1}>
        <text fg={theme.textDim}>
          {searchFocused() ? "Enter searches the discovery service." : "Up/down choose · Enter messages"}
        </text>
        <text fg={problem() ? theme.error : theme.textDim} height={2}>
          {loading()
            ? "Searching…"
            : (problem() ??
              (searched()
                ? `${discoveredUsers().length} people found. Profiles are public.`
                : "Search exact tags or languages. Nothing is published automatically."))}
        </text>
      </box>

      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1} paddingTop={1}>
        <For each={visibleUsers()}>
          {(user, idx) => {
            const isSel = () => !searchFocused() && pageStart() + idx() === selected();
            return (
              <box flexDirection="column" height={5} flexShrink={0}>
                <text
                  height={1}
                  fg={isSel() ? theme.textBright : theme.text}
                  attributes={createTextAttributes({ bold: true })}
                >
                  {`${isSel() ? ">" : " "} ${truncate(user.username, Math.max(8, dimensions().width - 5))}`}
                </text>
                <text height={1} fg={theme.textDim}>
                  {`  ${hexToShort(user.identityHex)} · ${user.online == null ? "status unknown" : user.online ? "online" : "offline"}`}
                </text>
                <text height={1} fg={theme.textDim}>{`  ${user.bio}`}</text>
                <text height={1} fg={theme.accent}>{`  ${user.interests.join(", ")}`}</text>
              </box>
            );
          }}
        </For>
        <Show when={searched() && !loading() && !problem() && discoveredUsers().length === 0}>
          <text fg={theme.textDim}>No people found. Try another tag.</text>
        </Show>
      </box>

      <StatusBar />
    </box>
  );
}
