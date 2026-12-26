import { RoomSession, type NexnetChain, type RoomPost } from "@nexnet/rooms";
import { mountNexnetRoom } from "@nexnet/rooms/embed";
import { MockChain, garden, gardenHost, post, unmount, workshop, workshopHost } from "./main.js";

const painted = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

async function mountWriter(host: HTMLElement) {
  const chain = new MockChain();
  const attempts: { room: string; text: string; reply: PromiseWithResolvers<RoomPost> }[] = [];
  let connected = true;
  const session: Pick<RoomSession, "identity" | "connected" | "canManageIdentity" | "post" | "disconnect"> = {
    identity: `Offline fixture: #${host.id}`,
    canManageIdentity: false,
    get connected() {
      return connected;
    },
    disconnect() {
      connected = false;
    },
    post(room, text) {
      const reply = Promise.withResolvers<RoomPost>();
      attempts.push({ room, text, reply });
      return reply.promise;
    },
  };

  // Only the file fixture substitutes the session factory. Never construct a
  // real RoomSession (even its constructor would generate a device key).
  const original = RoomSession.connect;
  const forbidden = (): never => {
    throw new Error("The offline composer cannot access an account or signer");
  };
  const widget = mountNexnetRoom(host, {
    chain,
    room: host.id,
    wallet: async () => {
      if (RoomSession.connect === original) forbidden();
      return {
        get account(): never {
          return forbidden();
        },
        sign: forbidden,
      };
    },
  });
  await widget.refresh();
  const root = host.shadowRoot;
  const connect = root?.querySelector<HTMLButtonElement>(".connect");
  const input = root?.querySelector("textarea");
  const send = root?.querySelector<HTMLButtonElement>(".send");
  const status = root?.querySelector('[role="status"]');
  const log = root?.querySelector('[role="log"]');
  if (!root || !connect || !input || !input.form || !send || !status || !log || !input.disabled || !send.disabled)
    throw new Error("Expected an initially disconnected composer");
  try {
    Object.assign(RoomSession, {
      connect: async (target: NexnetChain) => {
        if (target !== chain) forbidden();
        return session;
      },
    });
    connect.click();
    await painted();
  } finally {
    RoomSession.connect = original;
  }
  if (!input.matches(":read-write") || send.disabled) throw new Error("Mock composer did not become writable");
  const messages = () => Array.from(log.querySelectorAll("li p"), (body) => body.textContent);
  return { chain, widget, session, attempts, input, form: input.form, send, status, log, messages };
}

function* draft(input: HTMLTextAreaElement, text: string) {
  input.focus();
  input.select();
  yield { insert: text };
}

function* submit(input: HTMLTextAreaElement) {
  input.focus();
  yield "Tab";
  yield "Enter";
}

export async function* composer() {
  if (location.protocol !== "file:") throw new Error("Run the mock composer only in the offline file fixture");
  const passed: string[] = [];
  function check(condition: boolean, label: string) {
    if (!condition) throw new Error(label);
    passed.push(label);
  }
  unmount(gardenHost, garden);
  unmount(workshopHost, workshop);
  const a = await mountWriter(gardenHost);
  const b = await mountWriter(workshopHost);
  const additions: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) record.addedNodes.forEach((node) => additions.push(node.textContent ?? ""));
  });
  observer.observe(a.log, { childList: true, subtree: true });
  try {
    yield "audit";
    yield* submit(a.input);
    check(
      !a.attempts.length && a.input.validity.valueMissing && a.input.matches(":focus"),
      "An empty submit stays in the browser and focuses the required field",
    );
    const limit = "x".repeat(1996) + "🌱";
    for (const [kind, text] of [
      ["Whitespace", "   "],
      ["Oversized ASCII", "x".repeat(2001)],
      ["Oversized UTF-8", limit + "!"],
    ] as const) {
      yield* draft(a.input, text);
      yield* submit(a.input);
      check(
        !a.attempts.length && a.input.value === text && a.input.matches(":read-write"),
        `${kind} is rejected locally without truncating or sending the draft`,
      );
      check(
        a.input.matches(":focus") &&
          a.input.ariaInvalid === "true" &&
          a.input.ariaErrorMessageElements?.[0] === a.status &&
          !!a.status.textContent &&
          !b.status.textContent,
        `${kind} focuses the invalid field and identifies its own room's error`,
      );
      check(
        a.input.getBoundingClientRect().top >= 0 && a.status.getBoundingClientRect().bottom <= innerHeight,
        `${kind} leaves the draft and the entire error in view`,
      );
      yield { room: "garden", status: a.status.textContent };
    }
    yield "audit";
    const text = "  Plant <b>sage</b> 🌿  ";
    yield* draft(a.input, text);
    check(!a.status.textContent && !a.input.ariaInvalid, "Correcting the draft clears the validation error");
    yield* draft(b.input, limit);
    await a.widget.refresh();
    check(!a.attempts.length && !b.attempts.length && a.input.value === text, "Typing, blur and refresh never post");
    yield* submit(a.input);
    const first = a.attempts[0];
    check(
      first?.room === "garden" && first.text === text && a.input.matches(":read-only:focus") && a.send.disabled,
      "Explicit submit sends the original draft to garden and locks the composer",
    );
    yield { room: "garden", status: a.status.textContent };
    yield { insert: "Must not change the pending draft" };
    check(a.input.value === text, "Typing cannot edit a pending submission");
    a.form.requestSubmit();
    await a.widget.refresh();
    check(
      a.attempts.length === 1 && !a.messages().length && !additions.length,
      "Repeated submit and refresh while pending create no second request or optimistic row",
    );
    check(
      b.input.value === limit && b.input.matches(":read-write") && !b.send.disabled && !b.status.textContent,
      "Workshop keeps an independent writable draft",
    );
    first.reply.reject(new Error("Synthetic post failed"));
    await painted();
    check(
      a.status.textContent === "Synthetic post failed" &&
        a.input.value === text &&
        a.input.matches(":read-write") &&
        !a.send.disabled &&
        !a.messages().length,
      "A failed response preserves the draft and unlocks retry without adding a post",
    );
    check(a.input.matches(":focus-visible"), "Keyboard focus returns to the failed draft for editing or retry");
    yield { room: "garden", status: "Synthetic post failed" };
    yield "audit";
    yield* submit(b.input);
    const other = b.attempts[0];
    check(
      other?.room === "workshop" && other.text === limit && b.attempts.length === 1,
      "Exactly 2,000 UTF-8 bytes reach only workshop",
    );
    a.input.focus();
    const workshopPost = post(other.room, 1, other.text);
    b.chain.history = [workshopPost];
    await b.chain.sync();
    other.reply.resolve(workshopPost);
    await painted();
    check(
      !b.input.value &&
        b.messages().length === 1 &&
        b.messages()[0] === limit &&
        a.input.value === text &&
        a.status.textContent === "Synthetic post failed" &&
        !a.messages().length,
      "A successful neighbor post leaves the failed draft and error alone",
    );
    await a.widget.refresh();
    check(a.attempts.length === 1 && !additions.length, "Refresh does not retry a failed submission");
    check(a.input.matches(":focus-visible"), "Workshop confirmation cannot take focus back from garden");
    yield "Tab";
    yield "Enter";
    const retry = a.attempts[1];
    check(
      a.attempts.length === 2 && retry?.room === "garden" && retry.text === text && a.input.value === text,
      "Only an explicit retry resubmits the unchanged draft",
    );
    const confirmed = post(retry.room, 2, retry.text);
    a.chain.history = [confirmed];
    await a.widget.refresh();
    retry.reply.resolve(confirmed);
    await painted();
    await a.widget.refresh();
    check(
      !a.input.value && !a.send.disabled && a.status.textContent === "Posted to the chain.",
      "Confirmation clears the draft and replaces the failure notice",
    );
    check(
      a.messages().length === 1 && a.messages()[0] === text && !a.log.querySelector("b") && additions.length === 1,
      "History arriving before the acknowledgement and replaying afterward adds one literal message",
    );
    yield { room: "garden", status: a.status.textContent };
    yield "audit";
    yield* draft(a.input, "Pending at teardown");
    yield* submit(a.input);
    const delayed = a.attempts[2];
    check(delayed?.text === "Pending at teardown", "A new draft can be submitted after success");
    unmount(gardenHost, a.widget);
    check(
      !a.session.connected && gardenHost.shadowRoot?.childNodes.length === 0 && b.session.connected,
      "Teardown disconnects just the removed writer",
    );
    const next = await mountWriter(gardenHost);
    try {
      check(!next.input.value && !next.status.textContent && !next.messages().length, "Remount starts clean");
      yield* draft(next.input, "Replacement draft");
      delayed.reply.resolve(post(delayed.room, 3, delayed.text));
      await painted();
      a.form.requestSubmit();
      a.widget.destroy();
      check(
        a.attempts.length === 3 &&
          !next.attempts.length &&
          next.input.value === "Replacement draft" &&
          !next.status.textContent &&
          !next.messages().length &&
          gardenHost.shadowRoot?.activeElement === next.input,
        "Late success and stale controls cannot change the replacement draft, history or focus",
      );
      check(
        b.attempts.length === 1 &&
          b.messages().length === 1 &&
          b.messages()[0] === limit &&
          b.input.matches(":read-write"),
        "Workshop remains usable through teardown and remount",
      );
      check(!performance.getEntriesByType("resource").length, "The composer uses no external resources");
    } finally {
      unmount(gardenHost, next.widget);
    }
    return passed;
  } finally {
    observer.disconnect();
    a.widget.destroy();
    b.widget.destroy();
  }
}
