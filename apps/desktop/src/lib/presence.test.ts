import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiStub, type ApiStub } from "../test/api";
import { createEventStub, type EventStub } from "../test/events";
import { deferred } from "../test/deferred";
import type { WindowPresence } from "../bindings";

const box = vi.hoisted(() => ({ stub: null as ApiStub | null, events: null as EventStub | null }));

vi.mock("./api", async () => {
  const actual = await vi.importActual<typeof import("./api")>("./api");
  const api = await import("../test/api");
  const events = await import("../test/events");
  return { ...actual, api: api.createApiProxy(() => box.stub), ...events.eventListenerExports(() => box.events) };
});

import { pageShown, resetPresenceForTest, setWindowPresenceForTest, startPresence, subscribePresence, windowPresence } from "./presence";
import { clearWarmedImages, warmImages, warmedImageCount } from "./imageWarm";

describe("presence", () => {
  let visibility: DocumentVisibilityState = "visible";

  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    box.stub = createApiStub();
    box.events = createEventStub();
    resetPresenceForTest();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    resetPresenceForTest();
    vi.restoreAllMocks();
  });

  it("combines host presence and document visibility and deduplicates regardless of arrival order", () => {
    const calls: Array<{ shown: boolean; presence: WindowPresence }> = [];
    const stop = subscribePresence(() => calls.push({ shown: pageShown(), presence: windowPresence() }));

    // Order A: visibilitychange arrives first, then host tray event still notifies the tray transition.
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    setWindowPresenceForTest("tray");
    expect(calls).toEqual([
      { shown: false, presence: "shown" },
      { shown: false, presence: "tray" },
    ]);

    // Restoring visibility while still in tray keeps pageShown false and deduplicates.
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(2);

    // Restoring host presence wakes once.
    setWindowPresenceForTest("shown");
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual({ shown: true, presence: "shown" });

    // Order B: host tray event arrives first, then visibilitychange hidden is deduplicated.
    setWindowPresenceForTest("tray");
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual({ shown: false, presence: "tray" });
    stop();
  });

  it("queries initial host presence on start and ignores stale replies after a live event", async () => {
    const initial = deferred<WindowPresence>();
    box.stub!.handle("windowPresence", () => initial.promise);
    const stop = startPresence();
    await Promise.resolve();
    box.events!.emit("window:presence", "minimized");
    expect(windowPresence()).toBe("minimized");
    expect(pageShown()).toBe(false);

    // Late startup query returning shown must not overwrite the newer live event.
    initial.resolve("shown");
    await Promise.resolve();
    await Promise.resolve();
    expect(windowPresence()).toBe("minimized");
    expect(pageShown()).toBe(false);
    stop();
  });

  it("applies initial host presence when no newer event arrived", async () => {
    box.stub!.handle("windowPresence", async () => "tray" as const);
    const stop = startPresence();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(windowPresence()).toBe("tray");
    expect(pageShown()).toBe(false);
    stop();
  });

  it("pauses both playing audio and video when entering tray without touching paused media", () => {
    const audio = document.createElement("audio");
    const video = document.createElement("video");
    const idleAudio = document.createElement("audio");
    document.body.append(audio, video, idleAudio);

    vi.spyOn(audio, "paused", "get").mockReturnValue(false);
    vi.spyOn(audio, "ended", "get").mockReturnValue(false);
    const audioPause = vi.spyOn(audio, "pause").mockImplementation(() => {});

    vi.spyOn(video, "paused", "get").mockReturnValue(false);
    vi.spyOn(video, "ended", "get").mockReturnValue(false);
    const videoPause = vi.spyOn(video, "pause").mockImplementation(() => {});

    vi.spyOn(idleAudio, "paused", "get").mockReturnValue(true);
    const idlePause = vi.spyOn(idleAudio, "pause").mockImplementation(() => {});

    // Minimizing does not force-pause media.
    setWindowPresenceForTest("minimized");
    expect(audioPause).not.toHaveBeenCalled();
    expect(videoPause).not.toHaveBeenCalled();

    // Entering tray pauses both audio and video, preserving playback position.
    setWindowPresenceForTest("tray");
    expect(audioPause).toHaveBeenCalledTimes(1);
    expect(videoPause).toHaveBeenCalledTimes(1);
    expect(idlePause).not.toHaveBeenCalled();
  });

  it("releases warmed reader image references when entering tray", () => {
    clearWarmedImages();
    warmImages(["rrss://media/1", "rrss://media/2"]);
    expect(warmedImageCount()).toBe(2);

    setWindowPresenceForTest("minimized");
    expect(warmedImageCount()).toBe(2);

    setWindowPresenceForTest("tray");
    expect(warmedImageCount()).toBe(0);

    // Requests arriving while already in tray are ignored until shown again.
    warmImages(["rrss://media/3"]);
    expect(warmedImageCount()).toBe(0);
  });
});
