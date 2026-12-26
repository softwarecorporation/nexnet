import { NexnetChain, type RoomPost } from "@nexnet/rooms";
import { mountNexnetRoom } from "@nexnet/rooms/embed";

// Test-only read adapter. It never consumes unverified data in the production client.
// Both the injected fetch and the page CSP refuse network access.
export class MockChain extends NexnetChain {
  calls = 0;
  history: RoomPost[] = [];
  read: () => Promise<RoomPost[]> = async () => this.history;
  private loaded: RoomPost[] = [];

  constructor() {
    super({
      url: "https://offline.invalid",
      genesis: {
        version: 1,
        network: "two-room-ui-fixture",
        validator: "11".repeat(32),
        application: "22".repeat(32),
        owner: null,
      },
      fetch: async () => {
        throw new Error("Network access is forbidden in this fixture");
      },
    });
  }

  override async sync(): Promise<void> {
    this.calls++;
    this.loaded = await this.read();
  }

  override messages(room: string): RoomPost[] {
    return this.loaded.filter((post) => post.room === room);
  }
}

export function post(room: string, sequence: number, text: string): RoomPost {
  return {
    id: sequence.toString(16).padStart(64, "0"),
    height: sequence,
    room,
    identity: "33".repeat(32),
    username: "fixture_author",
    text,
    at: 1700000000000 + sequence * 1000,
  };
}

function host(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing host: ${id}`);
  return element;
}

// Only the host page knows where to resume navigation when a room goes away.
export function unmount(element: HTMLElement, room: ReturnType<typeof mountNexnetRoom>) {
  if (element.matches(":focus-within")) host("rooms-title").focus();
  room.destroy();
}

export const gardenHost = host("garden");
export const workshopHost = host("workshop");
export const gardenChain = new MockChain();
export const workshopChain = new MockChain();
const initial = [
  post("garden", 1, "Garden only: seedlings are ready."),
  post("workshop", 2, "Workshop only: benches are ready."),
];
gardenChain.history = workshopChain.history = initial;
export const garden = mountNexnetRoom(gardenHost, { chain: gardenChain, room: "garden" });
export const workshop = mountNexnetRoom(workshopHost, { chain: workshopChain, room: "workshop" });
