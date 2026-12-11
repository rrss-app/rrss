import { describe, expect, it, vi } from "vitest";
import type { FeedView } from "../lib/api";
import { createShellIntents, initialShellIntents, type IntentOverlay } from "./shellIntents";

function setup() {
  const opened: IntentOverlay[] = [];
  const intents = createShellIntents((overlay) => opened.push(overlay));
  return { intents, opened, settings: () => intents.getSnapshot().settings };
}

describe("settings intents", () => {
  it("opens settings on the subscribe tab by default and keeps the last tab across plain opens", () => {
    const { intents, opened, settings } = setup();
    expect(settings()).toEqual({ tab: "subscribe", connect: false });
    intents.openSettings({ tab: "translate" });
    intents.closed("settings");
    intents.openSettings();
    expect(opened).toEqual(["settings", "settings"]);
    expect(settings().tab).toBe("translate");
  });

  it("carries a site rule to the web page until the page uses it, even past closing settings", () => {
    const { intents, settings } = setup();
    const rule = { domain: "news.example", url: "https://news.example/a" };
    intents.openSettings({ tab: "web", siteRule: rule });
    expect(settings()).toMatchObject({ tab: "web", siteRule: rule });
    intents.closed("settings");
    expect(settings().siteRule).toBe(rule);
    intents.consumeSiteRule();
    expect(settings().siteRule).toBeUndefined();
  });

  it("asks the model page to add a connection once, and drops the request on close or tab switch", () => {
    const { intents, settings } = setup();
    intents.openSettings({ tab: "model", connect: true });
    expect(settings()).toMatchObject({ tab: "model", connect: true });
    intents.consumeConnect();
    expect(settings().connect).toBe(false);
    intents.openSettings({ tab: "model", connect: true });
    intents.closed("settings");
    expect(settings().connect).toBe(false);
    intents.openSettings({ tab: "model", connect: true });
    intents.switchSettingsTab("assistant");
    expect(settings()).toMatchObject({ tab: "assistant", connect: false });
  });

  it("scrolls to an anchor once and clears it when settings close", () => {
    const { intents, settings } = setup();
    intents.openSettings({ tab: "advanced", anchor: "advanced-network-proxy" });
    expect(settings()).toMatchObject({ tab: "advanced", anchor: "advanced-network-proxy" });
    intents.consumeAnchor();
    expect(settings().anchor).toBeUndefined();
    intents.openSettings({ tab: "advanced", anchor: "advanced-network-proxy" });
    intents.closed("settings");
    expect(settings().anchor).toBeUndefined();
    expect(settings().tab).toBe("advanced");
  });

  it("only writes the seeds it was given", () => {
    const { intents, settings } = setup();
    intents.openSettings({ tab: "model", connect: true });
    intents.openSettings({ tab: "translate" });
    expect(settings()).toMatchObject({ tab: "translate", connect: true });
  });
});

describe("overlay seeds", () => {
  it("opens add-feed with an optional address", () => {
    const { intents, opened } = setup();
    intents.openAddFeed("https://site.example");
    expect(intents.getSnapshot().addFeed).toBe("https://site.example");
    intents.openAddFeed();
    expect(intents.getSnapshot().addFeed).toBe("");
    expect(opened).toEqual(["add-feed", "add-feed"]);
  });

  it("holds the edited feed while its dialog is open", () => {
    const { intents, opened } = setup();
    const feed = { id: 3, title: "Example" } as FeedView;
    intents.openFeedEdit(feed);
    expect(intents.getSnapshot().feedEdit).toBe(feed);
    expect(opened).toEqual(["feed-edit"]);
    intents.closed("settings");
    expect(intents.getSnapshot().feedEdit).toBe(feed);
    intents.closed("feed-edit");
    expect(intents.getSnapshot().feedEdit).toBeNull();
  });

  it("opens a confirmation with its options", () => {
    const { intents, opened } = setup();
    const onOk = vi.fn();
    const onCancel = vi.fn();
    intents.ask("Delete", "Really?", onOk, { okLabel: "Delete", onCancel });
    expect(intents.getSnapshot().confirm).toEqual({ title: "Delete", message: "Really?", onOk, okLabel: "Delete", onCancel });
    expect(opened).toEqual(["confirm"]);
    intents.ask("Archive", "Sure?", onOk);
    expect(intents.getSnapshot().confirm).toEqual({ title: "Archive", message: "Sure?", onOk });
  });

  it("counts checklist reopen requests", () => {
    const { intents } = setup();
    intents.reopenChecklist();
    intents.reopenChecklist();
    expect(intents.getSnapshot().checklist).toBe(2);
  });

  it("notifies only on real changes", () => {
    const { intents } = setup();
    const listener = vi.fn();
    intents.subscribe(listener);
    intents.closed("about");
    intents.consumeAnchor();
    intents.closed("settings");
    expect(intents.getSnapshot()).toBe(initialShellIntents);
    expect(listener).not.toHaveBeenCalled();
  });
});
