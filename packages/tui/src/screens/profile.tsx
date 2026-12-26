import { createSignal, For, onCleanup, onMount } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { createTextAttributes } from "@opentui/core";
import { loadDiscoveryProfile, publishDiscoveryProfile, removeDiscoveryProfile } from "../dev-client";
import { navigate } from "../state";
import { theme } from "../theme";
import { StatusBar } from "../components/status-bar";

type Status =
  | { kind: "busy"; action: "Loading" | "Publishing" | "Removing" }
  | { kind: "ready" | "error"; message: string }
  | { kind: "confirmRemove" };

export function ProfileScreen() {
  const [bio, setBio] = createSignal("");
  const [interests, setInterests] = createSignal("");
  const [languages, setLanguages] = createSignal("");
  const [username, setUsername] = createSignal<string | null>(null);
  const [published, setPublished] = createSignal(false);
  const [field, setField] = createSignal(0);
  const [status, setStatus] = createSignal<Status>({ kind: "busy", action: "Loading" });
  let mounted = true;
  onCleanup(() => {
    mounted = false;
  });

  async function perform(action: "load" | "publish" | "remove") {
    setStatus({
      kind: "busy",
      action: action === "load" ? "Loading" : action === "publish" ? "Publishing" : "Removing",
    });
    try {
      if (action === "remove") {
        await removeDiscoveryProfile();
        if (!mounted) return;
        setPublished(false);
        setStatus({ kind: "ready", message: "Profile removed. The draft stays on this screen." });
        return;
      }
      let profile: Awaited<ReturnType<typeof loadDiscoveryProfile>>;
      if (action === "load") {
        profile = await loadDiscoveryProfile();
      } else {
        const tags = interests()
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean);
        const spoken = languages()
          .split(",")
          .map((language) => language.trim())
          .filter(Boolean);
        if ([tags, spoken].some((items) => items.length > 16 || items.some((item) => item.length > 32)))
          throw new Error("Use up to 16 tags and 16 languages, at most 32 characters each.");
        if (Array.from(new Intl.Segmenter().segment(bio())).length > 160)
          throw new Error("Shorten the bio to 160 characters before publishing.");
        profile = await publishDiscoveryProfile({ bio: bio(), interests: tags, languages: spoken });
      }
      if (!mounted) return;
      setBio(profile?.bio ?? "");
      setInterests(profile?.interests.join(", ") ?? "");
      setLanguages(profile?.languages.join(", ") ?? "");
      setUsername(profile?.username ?? null);
      setPublished(profile !== null);
      setStatus({
        kind: "ready",
        message: action === "publish" ? "Profile published." : "Nothing changes until you publish.",
      });
    } catch (error) {
      if (mounted)
        setStatus({
          kind: "error",
          message: error instanceof Error ? error.message : "Discovery is unavailable. Ctrl+R reloads.",
        });
    }
  }

  onMount(() => void perform("load"));

  useKeyboard((key) => {
    if (status().kind === "confirmRemove") {
      key.preventDefault();
      if (key.name === "y") void perform("remove");
      else if (key.name === "n" || key.name === "escape") setStatus({ kind: "ready", message: "Removal cancelled." });
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      navigate("chatList");
      return;
    }
    if (status().kind === "busy") return;
    if (key.name === "tab" || (key.ctrl && ["s", "r", "d"].includes(key.name))) key.preventDefault();
    if (key.name === "tab") setField((value) => (value + (key.shift ? 2 : 1)) % 3);
    if (key.ctrl && key.name === "s") void perform("publish");
    if (key.ctrl && key.name === "r") void perform("load");
    if (key.ctrl && key.name === "d") {
      setStatus(
        published() ? { kind: "confirmRemove" } : { kind: "ready", message: "No published profile to remove." },
      );
    }
  });

  const fields = [
    { label: "Bio", value: bio, change: setBio, limit: 8192 },
    { label: "Interest tags, comma-separated", value: interests, change: setInterests, limit: 527 },
    { label: "Languages, comma-separated", value: languages, change: setLanguages, limit: 527 },
  ];
  const message = () => {
    const value = status();
    switch (value.kind) {
      case "busy":
        return `${value.action}…`;
      case "confirmRemove":
        return "Remove the public profile? Y removes; N cancels. Copies may remain elsewhere.";
      case "ready":
      case "error":
        return value.message;
    }
  };

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" flexShrink={0} backgroundColor={theme.headerBg} paddingLeft={1} paddingRight={1}>
        <text fg={theme.accent} attributes={createTextAttributes({ bold: true })}>
          Public profile
        </text>
        <text fg={theme.textDim}>Esc back · Tab field · Ctrl+R reload</text>
        <text fg={theme.textDim}>Ctrl+S publish · Ctrl+D remove</text>
      </box>
      <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1} paddingTop={1}>
        <text fg={theme.textDim}>Publishing makes these fields public.</text>
        <text fg={theme.text}>{published() ? "Published profile" : "No published profile"}</text>
        <text fg={theme.textDim}>{`Username: ${username() ?? "managed by your wallet"}`}</text>
        <For each={fields}>
          {(item, index) => (
            <box flexDirection="column" flexShrink={0} paddingTop={1}>
              <text fg={theme.textDim}>{item.label}</text>
              <input
                value={item.value()}
                onInput={item.change}
                focused={field() === index() && (status().kind === "ready" || status().kind === "error")}
                on:enter={() => setField((value) => (value + 1) % 3)}
                width="100%"
                maxLength={item.limit}
                backgroundColor={theme.inputBg}
                focusedBackgroundColor={theme.inputFocused}
                textColor={theme.text}
                cursorColor={theme.accent}
              />
            </box>
          )}
        </For>
        <text fg={theme.textDim}> </text>
        <text fg={theme.textDim}>Bio: 160 characters. Tags/languages: 16 each, 32 characters per item.</text>
        <text
          fg={status().kind === "error" ? theme.error : status().kind === "confirmRemove" ? theme.warning : theme.text}
        >
          {message()}
        </text>
      </box>
      <StatusBar />
    </box>
  );
}
