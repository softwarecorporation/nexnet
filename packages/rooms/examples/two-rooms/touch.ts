import type { RoomPost } from "@nexnet/rooms";
import { mountNexnetRoom } from "@nexnet/rooms/embed";
import { garden, gardenChain, gardenHost, post, unmount, workshop, workshopHost } from "./main.js";

const painted = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

// The host supplies the hit point; only the browser driver supplies input.
async function* gesture(target: Element, dy = 0) {
  if (!dy) target.scrollIntoView({ block: "center", behavior: "instant" });
  await painted();
  const rect = target.getBoundingClientRect();
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  if (x < 0 || x >= innerWidth || Math.min(y, y + dy) < 0 || Math.max(y, y + dy) >= innerHeight)
    throw new Error(`Touch outside viewport: ${target.tagName} at ${x},${y} to ${y + dy}`);
  const events: string[] = [];
  const listeners = new AbortController();
  for (const type of ["pointerdown", "touchstart", "touchmove", "touchend", "click"]) {
    target.addEventListener(
      type,
      (event) => {
        if (event.isTrusted && (!(event instanceof PointerEvent) || event.pointerType === "touch"))
          events.push(event.type);
      },
      { capture: true, passive: true, signal: listeners.signal },
    );
  }
  yield { x, y, dy };
  await painted();
  listeners.abort();
  if (
    !["pointerdown", "touchstart", "touchend"].every((name) => events.includes(name)) ||
    events.includes("touchmove") !== Boolean(dy) ||
    events.filter((name) => name === "click").length !== (dy ? 0 : 1)
  )
    throw new Error(`Unexpected touch sequence on ${target.tagName}: ${events.join(", ")}`);
}

export async function* touch() {
  const passed: string[] = [];
  function check(condition: boolean, label: string) {
    if (!condition) throw new Error(label);
    passed.push(label);
  }
  check(
    matchMedia("(pointer: coarse)").matches && navigator.maxTouchPoints > 0 && innerWidth <= 390,
    `Touch enabled at ${innerWidth}×${innerHeight}, ${navigator.maxTouchPoints} touch points`,
  );
  await Promise.all([garden.refresh(), workshop.refresh()]);
  const root = gardenHost.shadowRoot;
  const neighbor = workshopHost.shadowRoot;
  const history = root?.querySelector('[role="log"]');
  const otherHistory = neighbor?.querySelector('[role="log"]');
  const refresh = root?.getElementById("refresh");
  const status = root?.querySelector('[role="status"]');
  const otherStatus = neighbor?.querySelector('[role="status"]');
  const summary = root?.querySelector("summary");
  const otherSummary = neighbor?.querySelector("summary");
  if (
    !root ||
    !neighbor ||
    !history ||
    !otherHistory ||
    !refresh ||
    !status ||
    !otherStatus ||
    !summary ||
    !otherSummary
  )
    throw new Error("Missing room controls");

  window.scrollTo(0, 0);
  check(history.scrollHeight === history.clientHeight, "The initial history fits without scrolling");
  yield* gesture(history, -150);
  check(scrollY > 0 && history.scrollTop === 0, "Swiping a short history scrolls the host page");
  const pageY = scrollY;
  gardenChain.history = [
    ...gardenChain.history,
    ...Array.from({ length: 18 }, (_, i) => post("garden", i + 3, `Garden entry ${i + 1}`)),
  ];
  await garden.refresh();
  const bottom = history.scrollTop;
  check(
    bottom > history.clientHeight && Math.abs(history.scrollHeight - history.clientHeight - bottom) < 1,
    "Long history opens on the newest messages",
  );
  yield* gesture(history, -140);
  check(scrollY === pageY && history.scrollTop === bottom, "Swiping past the newest post stays in the room");
  yield* gesture(history, 190);
  const reading = history.scrollTop;
  check(
    reading < bottom && scrollY === pageY && otherHistory.scrollTop === 0,
    "A downward swipe reveals older posts only in garden",
  );
  yield* gesture(history, -80);
  const position = history.scrollTop;
  check(position > reading && position < bottom && scrollY === pageY, "An upward swipe returns toward newer posts");

  refresh.scrollIntoView({ block: "center", behavior: "instant" });
  const beforeSwipe = scrollY;
  yield* gesture(refresh, -120);
  check(scrollY > beforeSwipe && !status.textContent, "Swiping over Refresh scrolls the page without activating it");

  const held = Promise.withResolvers<RoomPost[]>();
  gardenChain.read = () => held.promise;
  yield* gesture(refresh);
  check(
    root.activeElement === refresh && status.textContent?.includes("Refreshing") === true,
    "Tapping Refresh focuses it and shows progress",
  );
  held.reject(new Error("Synthetic history unavailable"));
  await painted();
  check(
    status.textContent === "Synthetic history unavailable" &&
      !otherStatus.textContent &&
      root.activeElement === refresh &&
      history.scrollTop === position,
    "Only garden reports the error and retains focus and reading position",
  );
  yield* gesture(otherSummary);
  check(
    neighbor.activeElement === otherSummary &&
      neighbor.querySelector("details")?.open === true &&
      status.textContent === "Synthetic history unavailable",
    "Workshop remains usable during the garden outage",
  );
  const retry = Promise.withResolvers<RoomPost[]>();
  gardenChain.read = () => retry.promise;
  yield* gesture(refresh);
  check(
    root.activeElement === refresh && status.textContent?.includes("Refreshing") === true && !otherStatus.textContent,
    "A second tap retries only garden",
  );
  const recovered = [...gardenChain.history, post("garden", 21, "Recovered garden post")];
  retry.resolve(recovered);
  await painted();
  check(
    status.textContent === "History refreshed." &&
      history.querySelector("li:last-child p")?.textContent === "Recovered garden post" &&
      history.scrollTop === position &&
      root.activeElement === refresh &&
      otherHistory.querySelector("li:only-child p")?.textContent === "Workshop only: benches are ready." &&
      neighbor.querySelector("details")?.open === true &&
      !otherStatus.textContent,
    "Recovery preserves garden's reading position and focus without changing workshop",
  );
  const firstVisiblePost = () => {
    const view = history.getBoundingClientRect();
    return Array.from(history.querySelectorAll("li p")).find((message) => {
      const box = message.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom;
    })?.textContent;
  };
  const beforeRoll = firstVisiblePost();
  const hostPosition = scrollY;
  gardenChain.read = async () => [...recovered.slice(1), post("garden", 22, "Next garden post")];
  await garden.refresh();
  await painted();
  check(
    !!beforeRoll &&
      firstVisiblePost() === beforeRoll &&
      scrollY === hostPosition &&
      history.querySelector("li:last-child p")?.textContent === "Next garden post",
    "Rolling the history keeps the same post in view without moving the page",
  );
  yield* gesture(otherSummary);
  yield* gesture(summary);
  check(
    root.activeElement === summary &&
      root.querySelector("details")?.open === true &&
      !neighbor.querySelector("details")?.open,
    "A tap expands and focuses only the garden disclosure",
  );
  unmount(gardenHost, garden);
  check(
    document.activeElement?.id === "rooms-title" && !root.childNodes.length,
    "Removing the touched room returns focus to the host heading",
  );
  const replacement = mountNexnetRoom(gardenHost, { room: "garden", chain: gardenChain });
  await replacement.refresh();
  garden.destroy();
  check(
    document.activeElement?.id === "rooms-title" &&
      root.querySelector("details")?.open === false &&
      !root.querySelector('[role="status"]')?.textContent,
    "Remount starts clean without taking focus",
  );
  const newRefresh = root.getElementById("refresh");
  const newHistory = root.querySelector('[role="log"]');
  const newStatus = root.querySelector('[role="status"]');
  if (!newRefresh || !newHistory || !newStatus) throw new Error("Missing remounted room controls");
  gardenChain.read = async () => [post("garden", 23, "New garden history")];
  yield* gesture(newRefresh);
  check(
    root.activeElement === newRefresh &&
      newStatus.textContent === "History refreshed." &&
      newHistory.querySelector("li:only-child p")?.textContent === "New garden history",
    "Refresh responds to touch on the replacement mount",
  );
  check(
    newRefresh.getBoundingClientRect().top >= 0 && newStatus.getBoundingClientRect().bottom <= innerHeight,
    "Shortening the history keeps the focused Refresh button and status on screen",
  );
  window.scrollTo(0, 0);
  yield* gesture(newHistory, -150);
  check(scrollY > 0 && newHistory.scrollTop === 0, "Shortening a long history restores host scrolling");
  yield* gesture(otherSummary);
  unmount(gardenHost, replacement);
  await painted();
  const remainingControl = otherSummary.getBoundingClientRect();
  check(
    neighbor.activeElement === otherSummary &&
      neighbor.querySelector("details")?.open === true &&
      remainingControl.top >= 0 &&
      remainingControl.bottom <= innerHeight,
    "Removing the other room keeps the focused workshop disclosure open and visible",
  );
  yield* gesture(otherSummary);
  check(neighbor.querySelector("details")?.open === false, "Workshop still responds after garden teardown");
  check(
    document.documentElement.scrollWidth === innerWidth && !performance.getEntriesByType("resource").length,
    "No horizontal overflow or external resources",
  );
  return passed;
}
