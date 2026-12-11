import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SearchHitView } from "../../lib/api";
import { articleState } from "../../lib/articleState";
import { i18n } from "../../i18n";
import type { TestClock } from "../../test/clock";
import { typeInto } from "../../test/fixtures/shell";
import { createReactHarness } from "../../test/react";
import { CommandPalette } from "./CommandPalette";

const harness = createReactHarness();
let clock: TestClock;
beforeEach(() => {
  clock = harness.useClock();
  // Mid width: the preview column is shown next to the results.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
});
afterEach(() => { harness.cleanup(); vi.restoreAllMocks(); });

const hit = (id: number, extra: Partial<SearchHitView> = {}): SearchHitView => ({
  id, title: `Result ${id}`, feed_title: "Example Source", feed_icon_href: "", published_at: null, score: 1, snippet: "",
  read: false, starred: false, title_match: true, body_match: false, ...extra,
});

it("result rows and the preview show the shared read and star state, and a search sent later corrects it", async () => {
  let server = [hit(1), hit(2)];
  const onSearch = vi.fn(async () => server);
  const { host } = harness.mount(<CommandPalette open onClose={() => {}} onSearch={onSearch} onOpen={() => {}} />);
  await harness.flush();
  const input = host.querySelector<HTMLInputElement>(".command-palette-input")!;
  const rows = () => [...host.querySelectorAll<HTMLElement>(".search-row")];
  const starredIn = (el: Element | null | undefined) => !!el?.querySelector(".search-row-star");
  typeInto(input, "result");
  await clock.advance(200);
  await harness.flush();
  expect(rows().map((el) => el.dataset.read)).toEqual([undefined, undefined]);

  // Read and starred elsewhere (the reader, a list) while the results stay open.
  act(() => articleState.set(1, { read: true, starred: true }));
  expect(rows()[0].dataset.read).toBe("true");
  expect(starredIn(rows()[0])).toBe(true);
  expect(host.querySelector(".search-preview-meta")?.textContent).toContain(i18n.t("state.starred", { ns: "search" }));

  // The host has since changed both back; results requested after that win.
  server = [hit(1), hit(2, { starred: true })];
  typeInto(input, "results");
  await clock.advance(200);
  await harness.flush();
  expect(onSearch).toHaveBeenCalledTimes(2);
  expect(rows()[0].dataset.read).toBeUndefined();
  expect(rows().map(starredIn)).toEqual([false, true]);
});
