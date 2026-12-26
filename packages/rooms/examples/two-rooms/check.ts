import { mountNexnetRoom } from "@nexnet/rooms/embed";
import type { RoomPost } from "@nexnet/rooms";
import { composer } from "./composer.js";
import { keyboard } from "./keyboard.js";
import { MockChain, garden, gardenChain, gardenHost, post, workshop, workshopChain, workshopHost } from "./main.js";
import { touch } from "./touch.js";

function root(host: HTMLElement): ShadowRoot {
  if (!host.shadowRoot) throw new Error("Widget has no shadow root");
  return host.shadowRoot;
}

function text(host: HTMLElement, selector: string): string {
  return root(host).querySelector(selector)?.textContent ?? "";
}

export async function verify(): Promise<string[]> {
  const passed: string[] = [];
  function check(condition: boolean, label: string) {
    if (!condition) throw new Error(label);
    passed.push(label);
  }
  await Promise.all([garden.refresh(), workshop.refresh()]);
  check(text(gardenHost, "h2") === "#garden" && text(workshopHost, "h2") === "#workshop", "Two independent mounts");
  check(
    text(gardenHost, "li p") === "Garden only: seedlings are ready." &&
      text(workshopHost, "li p") === "Workshop only: benches are ready." &&
      root(gardenHost).querySelectorAll("li").length === 1 &&
      root(workshopHost).querySelectorAll("li").length === 1,
    "Room histories do not leak between mounts",
  );
  for (const host of [gardenHost, workshopHost]) {
    check(
      root(host).querySelector<HTMLTextAreaElement>("textarea")?.disabled === true &&
        root(host).querySelector<HTMLButtonElement>(".connect")?.disabled === true,
      `${host.id} is read-only without a wallet`,
    );
  }
  const details = root(gardenHost).querySelector("details");
  if (!details) throw new Error("Missing username disclosure");
  details.open = true;
  check(root(workshopHost).querySelector("details")?.open === false, "Disclosure state is isolated");
  gardenChain.history = [...gardenChain.history, post("garden", 3, "Literal <b>garden</b> text")];
  await garden.refresh();
  check(
    text(gardenHost, "li:last-child p") === "Literal <b>garden</b> text" &&
      !root(gardenHost).querySelector("li b") &&
      root(workshopHost).querySelectorAll("li").length === 1,
    "Refreshing one room changes only its text-safe history",
  );
  gardenChain.read = async () => {
    throw new Error("Synthetic garden outage");
  };
  await garden.refresh();
  check(
    text(gardenHost, ".notice") === "Synthetic garden outage" && text(workshopHost, ".notice") === "",
    "Transport errors stay in their own widget",
  );
  garden.disconnect();
  check(text(workshopHost, "li p") === "Workshop only: benches are ready.", "Disconnect leaves the other mount intact");

  let release: (posts: RoomPost[]) => void = () => {
    throw new Error("Missing held read");
  };
  gardenChain.read = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const calls = gardenChain.calls;
  const pending = garden.refresh();
  const duplicate = garden.refresh();
  check(
    gardenChain.calls === calls + 1 && pending === duplicate,
    "Concurrent refreshes share one transport read per widget",
  );
  garden.destroy();
  check(
    root(gardenHost).childNodes.length === 0 && root(workshopHost).childNodes.length > 0,
    "Destroy clears only its own host",
  );
  const replacementChain = new MockChain();
  replacementChain.history = [post("garden", 4, "Replacement garden history")];
  const replacement = mountNexnetRoom(gardenHost, { chain: replacementChain, room: "garden" });
  try {
    await replacement.refresh();
    release([post("garden", 5, "Stale response must not appear")]);
    await pending;
    check(
      text(gardenHost, "li p") === "Replacement garden history",
      "Delayed completion cannot overwrite a replacement mount",
    );
    garden.destroy();
    garden.disconnect();
    await garden.refresh();
    check(
      text(gardenHost, "li p") === "Replacement garden history",
      "Repeated cleanup through a stale handle cannot remove the replacement",
    );
    const oldCalls = gardenChain.calls;
    const activeCalls = workshopChain.calls;
    await new Promise((resolve) => setTimeout(resolve, 5200));
    check(
      gardenChain.calls === oldCalls && workshopChain.calls > activeCalls,
      "Destroyed mount stops polling while its neighbor continues",
    );
    replacement.destroy();
    check(root(gardenHost).childNodes.length === 0, "Replacement teardown leaves an empty reusable host");
    const final = mountNexnetRoom(gardenHost, { chain: replacementChain, room: "garden" });
    await final.refresh();
    check(
      text(gardenHost, "li p") === "Replacement garden history" &&
        root(gardenHost).querySelectorAll("section").length === 1,
      "Remount restores exactly one widget",
    );
    check(document.documentElement.scrollWidth === innerWidth, "Host fits the viewport without horizontal overflow");
    const receipt = document.getElementById("receipt");
    if (receipt) receipt.textContent = `${passed.length} checks passed at ${innerWidth}px`;
    return passed;
  } catch (error) {
    replacement.destroy();
    workshop.destroy();
    throw error;
  }
}

Object.assign(globalThis, { twoRoomFixture: { verify, keyboard: keyboard(), touch: touch(), composer: composer() } });
