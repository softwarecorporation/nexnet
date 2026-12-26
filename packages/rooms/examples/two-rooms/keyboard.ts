import type { RoomPost } from "@nexnet/rooms";
import { mountNexnetRoom } from "@nexnet/rooms/embed";
import { garden, gardenChain, gardenHost, post, unmount, workshop, workshopHost } from "./main.js";

// The driver sends real keys and checks the browser's accessibility tree at
// each status change. Synthetic events would skip native keyboard behavior.
export async function* keyboard() {
  const passed: string[] = [];
  function check(condition: boolean, label: string) {
    if (!condition) throw new Error(label);
    passed.push(label);
  }

  function focus(host: HTMLElement, target: "history" | "Refresh" | "Your username") {
    const active = host.shadowRoot?.activeElement;
    const actual = active?.role === "log" ? "history" : active?.textContent;
    if (!active || document.activeElement !== host || actual !== target)
      throw new Error(`Expected focus on ${host.id} ${target}, got ${document.activeElement?.id} ${actual}`);
    const style = getComputedStyle(active);
    const box = active.getBoundingClientRect();
    const section = active.closest("section")?.getBoundingClientRect();
    const width = parseFloat(style.outlineWidth);
    const edge = width + parseFloat(style.outlineOffset);
    check(
      active.matches(":focus-visible") &&
        style.outlineStyle !== "none" &&
        width >= 2 &&
        style.outlineColor !== "rgba(0, 0, 0, 0)" &&
        box.width > 0 &&
        box.height > 0 &&
        !!section &&
        box.left - edge >= Math.max(0, section.left) &&
        box.right + edge <= Math.min(innerWidth, section.right) &&
        box.top - edge >= Math.max(0, section.top) &&
        box.bottom + edge <= Math.min(innerHeight, section.bottom),
      `${host.id} ${target} has visible, unclipped keyboard focus`,
    );
  }

  await Promise.all([garden.refresh(), workshop.refresh()]);
  const gardenRoot = gardenHost.shadowRoot;
  const workshopRoot = workshopHost.shadowRoot;
  const log = gardenRoot?.querySelector('[role="log"]');
  const status = gardenRoot?.querySelector('[role="status"]');
  const neighbor = workshopRoot?.querySelector('[role="status"]');
  const disclosure = gardenRoot?.querySelector("details");
  const otherDisclosure = workshopRoot?.querySelector("details");
  if (!gardenRoot || !workshopRoot || !log || !status || !neighbor || !disclosure || !otherDisclosure)
    throw new Error("Missing room log, status, or username disclosure");
  for (const root of [gardenRoot, workshopRoot]) {
    const live = root.querySelector('[role="status"]');
    const history = root.querySelector('[role="log"]');
    check(live?.ariaLive === "polite" && live.ariaAtomic === "true", `${root.host.id} status is polite and atomic`);
    check(
      history?.ariaLive === "polite" && history.ariaRelevant === "additions",
      `${root.host.id} log announces only additions`,
    );
  }

  const skip = document.querySelector('a[href="#workshop"]');
  const back = document.querySelector('a[href="#rooms-title"]');
  if (!skip || !back) throw new Error("Missing host navigation links");
  yield "Tab";
  check(skip.matches(":focus-visible"), "Tab starts on the host link before both rooms");
  yield "Tab";
  focus(gardenHost, "history");
  yield "Tab";
  focus(gardenHost, "Refresh");
  const read = Promise.withResolvers<RoomPost[]>();
  gardenChain.read = () => read.promise;
  yield "Enter";
  check(
    status.textContent?.includes("Refreshing") === true && !neighbor.textContent,
    "Only garden announces a pending refresh",
  );
  yield { room: gardenHost.id, status: status.textContent };
  let repeats = 0;
  const observer = new MutationObserver(() => repeats++);
  const changes = { childList: true, subtree: true, characterData: true };
  observer.observe(status, changes);
  yield "Enter";
  observer.disconnect();
  check(repeats === 0, "Repeated activation does not announce the same pending refresh twice");
  const pending = garden.refresh();
  read.reject(new Error("Synthetic history unavailable"));
  await pending;
  check(
    status.textContent === "Synthetic history unavailable" && !neighbor.textContent,
    "Only garden announces the error",
  );
  yield { room: gardenHost.id, status: status.textContent };
  focus(gardenHost, "Refresh");
  observer.observe(status, changes);
  await garden.refresh();
  observer.disconnect();
  check(repeats === 0, "An unchanged outage does not repeat the live announcement");

  const additions: string[] = [];
  const arrivals = new MutationObserver((records) => {
    for (const record of records) record.addedNodes.forEach((node) => additions.push(node.textContent ?? ""));
  });
  arrivals.observe(log, { childList: true, subtree: true });
  const fresh = post("garden", 3, "Fresh seedlings");
  gardenChain.read = async () => [...gardenChain.history, fresh];
  yield "Space";
  check(
    status.textContent?.includes("refreshed") === true && !neighbor.textContent,
    "Space retries and announces recovery locally",
  );
  yield { room: gardenHost.id, status: status.textContent };
  check(
    additions.length === 1 &&
      additions[0]?.includes("Fresh seedlings") === true &&
      log.querySelectorAll("li").length === 2 &&
      workshopRoot.querySelectorAll("li").length === 1,
    "The live log adds just the new post without replaying previous posts",
  );
  additions.length = 0;
  gardenChain.read = async () => [fresh, post("garden", 4, "First bloom")];
  await garden.refresh();
  check(
    additions.length === 1 &&
      additions[0]?.includes("First bloom") === true &&
      Array.from(log.querySelectorAll("li p"), (body) => body.textContent).join("|") === "Fresh seedlings|First bloom",
    "Rolling history removes the oldest post without announcing retained posts",
  );
  arrivals.disconnect();
  focus(gardenHost, "Refresh");
  yield "Tab";
  focus(gardenHost, "Your username");
  yield "Enter";
  check(disclosure.open && !otherDisclosure.open, "Enter expands only the garden disclosure");
  yield "Tab";
  focus(workshopHost, "history");
  yield "Tab";
  focus(workshopHost, "Refresh");
  yield "Space";
  check(
    neighbor.textContent?.includes("refreshed") === true,
    "Workshop refresh announces success even without new posts",
  );
  yield { room: workshopHost.id, status: neighbor.textContent };
  yield "Tab";
  focus(workshopHost, "Your username");
  yield "Space";
  check(disclosure.open && otherDisclosure.open, "Space expands the second disclosure independently");
  yield "Tab";
  check(back.matches(":focus-visible"), "Tab reaches the host link after both rooms without a focus trap");
  yield "Shift+Tab";
  focus(workshopHost, "Your username");
  yield "Shift+Tab";
  focus(workshopHost, "Refresh");
  const previous = workshopRoot.activeElement;
  unmount(gardenHost, garden);
  const next = mountNexnetRoom(gardenHost, { room: "garden", chain: gardenChain });
  await next.refresh();
  check(
    workshopRoot.activeElement === previous && otherDisclosure.open,
    "Replacing an inactive room preserves its neighbor's focus and state",
  );
  yield "Shift+Tab";
  focus(workshopHost, "history");
  yield "Shift+Tab";
  focus(gardenHost, "Your username");
  yield "Shift+Tab";
  focus(gardenHost, "Refresh");
  next.disconnect();
  focus(gardenHost, "Refresh");
  yield "Shift+Tab";
  focus(gardenHost, "history");
  yield "Shift+Tab";
  check(skip.matches(":focus-visible"), "Shift+Tab returns to the host link before both rooms");
  yield "Tab";
  focus(gardenHost, "history");
  unmount(gardenHost, next);
  check(
    document.activeElement?.matches("#rooms-title:focus-visible") === true && !gardenRoot.activeElement,
    "Focused teardown returns visibly to the host heading",
  );
  const final = mountNexnetRoom(gardenHost, { room: "garden", chain: gardenChain });
  await final.refresh();
  next.destroy();
  check(document.activeElement?.id === "rooms-title", "Remount and stale cleanup do not take focus");
  yield "Tab";
  check(skip.matches(":focus-visible"), "Tab resumes in host order after remount");
  yield "Tab";
  focus(gardenHost, "history");
  check(
    !gardenRoot.querySelector("details")?.open &&
      !gardenRoot.querySelector('[role="status"]')?.textContent &&
      otherDisclosure.open &&
      neighbor.textContent?.includes("refreshed") === true,
    "The remounted room starts clean while the neighbor stays open",
  );
  return passed;
}
