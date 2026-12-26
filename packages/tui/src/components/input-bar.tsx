import type { InputRenderable } from "@opentui/core";
import { theme } from "../theme";

export function InputBar(props: { onSend: (text: string) => void; placeholder?: string }) {
  let inputRef: InputRenderable;

  function handleSend(value: string) {
    const text = value.trim();
    if (!text) return;
    props.onSend(text);
    inputRef.value = "";
  }

  return (
    <box flexDirection="row" alignItems="center" backgroundColor={theme.inputBg} paddingLeft={1} paddingRight={1}>
      <text fg={theme.accent} flexShrink={0}>
        {">"}{" "}
      </text>
      <input
        ref={(input) => (inputRef = input)}
        placeholder={props.placeholder ?? "type a message…"}
        on:enter={handleSend}
        focused
        flexGrow={1}
        minWidth={0}
        backgroundColor={theme.inputBg}
        focusedBackgroundColor={theme.inputFocused}
        textColor={theme.text}
        cursorColor={theme.accent}
      />
    </box>
  );
}
