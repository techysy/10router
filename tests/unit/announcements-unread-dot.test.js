import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { normalizeFeed, computeUnread } from "@/shared/components/AnnouncementsModal.js";

const CACHE_KEY = "10r.announcements.cache";
const SEEN_KEY = "10r.announcements.seen";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

describe("announcements unread dot cache compatibility", () => {
  const today = new Date().toISOString().slice(0, 10);
  const sampleItems = [
    { id: "a-1", title: "Notice 1", date: today, level: "promo" },
    { id: "a-2", title: "Notice 2", date: today, level: "warning" },
  ];

  beforeEach(() => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizeFeed accepts both { items } envelopes and cached arrays", () => {
    const fromEnvelope = normalizeFeed({ items: sampleItems });
    const fromArray = normalizeFeed(fromEnvelope);

    expect(fromEnvelope).toHaveLength(2);
    expect(fromArray).toEqual(fromEnvelope);
  });

  it("computeUnread counts unseen items from an already-normalized cached array", () => {
    const cached = normalizeFeed({ items: sampleItems });
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(cached));

    expect(computeUnread()).toBe(2);

    window.localStorage.setItem(SEEN_KEY, JSON.stringify(["a-1"]));
    expect(computeUnread()).toBe(1);

    window.localStorage.setItem(SEEN_KEY, JSON.stringify(["a-1", "a-2"]));
    expect(computeUnread()).toBe(0);
  });

  it("computeUnread caps the badge count at the top 10 displayable items", () => {
    const twelve = Array.from({ length: 12 }, (_, idx) => ({
      id: `item-${idx}`,
      title: `Item ${idx}`,
      date: today,
      level: "info",
    }));
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(normalizeFeed({ items: twelve })));

    expect(computeUnread()).toBe(10);
  });
});
