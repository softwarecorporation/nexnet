import { createSignal, onCleanup, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { requestDevHistory, reviewDevExport } from "../dev-client";
import { TransferError } from "../history-archive";
import { activePeer, addMessage, navigate, setActivePeer } from "../state";
import { theme } from "../theme";
import { StatusBar } from "../components/status-bar";

type Receiver = ReturnType<typeof requestDevHistory>;
type Step =
  | { kind: "choose" }
  | { kind: "waiting"; receiver: Receiver }
  | { kind: "export"; review: ReturnType<typeof reviewDevExport> }
  | { kind: "restore"; receiver: Receiver; review: ReturnType<Receiver["review"]> }
  | { kind: "saved"; code: string }
  | { kind: "restored"; count: number };

export function HistoryScreen() {
  const [step, setStep] = createSignal<Step>({ kind: "choose" });
  const [error, setError] = createSignal("");
  onCleanup(() => {
    const current = step();
    if ("receiver" in current) current.receiver.close();
  });

  useKeyboard((key) => {
    if (key.ctrl || key.meta) return;
    key.preventDefault();
    if (key.name === "escape") {
      setActivePeer(null);
      navigate("chatList");
      return;
    }
    const current = step();
    const peer = activePeer();
    try {
      if (current.kind === "choose" && key.name === "r") {
        setStep({ kind: "waiting", receiver: requestDevHistory() });
      } else if (current.kind === "choose" && key.name === "e" && peer) {
        setStep({ kind: "export", review: reviewDevExport(peer) });
      } else if (current.kind === "waiting" && key.name === "i") {
        setStep({ kind: "restore", receiver: current.receiver, review: current.receiver.review() });
      } else if (current.kind === "export" && key.name === "y") {
        setStep({ kind: "saved", code: current.review.approve() });
      } else if (current.kind === "restore" && key.name === "y") {
        const copies = current.review.approve();
        for (const { peerHex, message } of copies) addMessage(peerHex, message);
        setStep({ kind: "restored", count: copies.length });
      } else return;
      setError("");
    } catch (failure) {
      if (current.kind === "restore") setStep({ kind: "waiting", receiver: current.receiver });
      if (current.kind === "export") setStep({ kind: "choose" });
      const fallback =
        current.kind === "restore"
          ? "No messages restored. Check storage, then press i to review again."
          : "Transfer failed. Check your files and device approvals.";
      setError(failure instanceof TransferError ? failure.message : fallback);
    }
  });

  function instructions() {
    const current = step();
    const peer = activePeer();
    switch (current.kind) {
      case "choose":
        return `New device\nr  Create a signed request\n   Shares account and device IDs.\n\nOld device\n${peer ? `e  Review export for ${peer.slice(0, 12)}` : "Select a DM on the chat list first."}\n\nOnly received and delivered text.\nNo private keys, queues or rooms.`;
      case "waiting":
        return `Request code\n${current.receiver.code}\n\nTake request.nx to the old device.\nKeep this screen open. Bring back\nhistory.nx within five minutes.\n\ni  Inspect history.nx`;
      case "export":
      case "restore": {
        const exporting = current.kind === "export";
        const { code, peerHex, count } = current.review;
        return [
          `${exporting ? "Request" : "Archive"} code`,
          code,
          "",
          `DM with`,
          peerHex.slice(0, 32),
          peerHex.slice(32),
          `${count} text ${count === 1 ? "message" : "messages"}`,
          "",
          "Compare codes on both devices.",
          "Only if they match:",
          `y  ${exporting ? "Save encrypted history.nx" : "Restore these messages"}`,
        ].join("\n");
      }
      case "saved":
        return `Archive code\n${current.code}\n\nTake history.nx to the new device.\nCompare this code before restoring.`;
      case "restored":
        return `Restored ${current.count} new ${current.count === 1 ? "message" : "messages"}.\n\nTransferred text has no local receipt.\nThe 24-hour window starts at the\noriginal send or receipt.`;
    }
  }

  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexDirection="column" backgroundColor={theme.headerBg} paddingLeft={1}>
        <text fg={theme.accent}>Transfer DM history</text>
        <text fg={theme.textDim}>Esc back · ~/.nexnet-transfer</text>
      </box>
      <box flexDirection="column" flexGrow={1} padding={1}>
        <text fg={theme.text}>{instructions()}</text>
        <Show when={error()}>
          <text fg={theme.error}>{error()}</text>
        </Show>
      </box>
      <StatusBar />
    </box>
  );
}
