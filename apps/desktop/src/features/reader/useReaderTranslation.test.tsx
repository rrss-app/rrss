import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReaderView, TranslationSnapshot } from "../../bindings";
import { createApiStub, type ApiStub } from "../../test/api";
import { createEventStub, type EventStub } from "../../test/events";
import { readerView, translationReply, translationSnapshot } from "../../test/fixtures/reader";
import { createReactHarness } from "../../test/react";
import { useReaderTranslation } from "./useReaderTranslation";
import type { TranslationSessionView } from "./translationSession";

const box = vi.hoisted(() => ({ api: null as ApiStub | null, events: null as EventStub | null }));
vi.mock("../../lib/api", async () => {
  const { createApiProxy } = await import("../../test/api");
  const { eventListenerExports } = await import("../../test/events");
  return { api: createApiProxy(() => box.api), ...eventListenerExports(() => box.events) };
});

const harness = createReactHarness();
const ticket = { articleId: 1, session: 1 };
const saved: TranslationSnapshot = {
  ...translationSnapshot(readerView(1)), seq: 4, phase: "completed", save: "saved", units: ["done", "done"], title: "Title",
  blocks: [{ index: 0, ir: { t: "p", inlines: [{ t: "t", text: "Translated paragraph" }] } }],
};

beforeEach(() => {
  box.api = createApiStub(); box.events = createEventStub();
  box.api.handle("translateAttach", () => {}); box.api.handle("translateDetach", () => {});
});
afterEach(() => { harness.cleanup(); box.api!.assertNoUnexpectedCalls(); });

/** 挂上翻译会话，记下每次发布给阅读器的状态与对宿主视图的更新。 */
async function mount(reader: ReaderView) {
  const published: TranslationSessionView[] = [];
  const onReader = vi.fn();
  function Probe() {
    const state = useReaderTranslation(reader, ticket, () => true, onReader, () => {}, 0).state;
    if (published.at(-1) !== state) published.push(state);
    return null;
  }
  const clock = harness.useClock();
  harness.mount(<Probe />);
  const settle = async () => { await harness.flush(); await clock.advance(100); await harness.flush(); };
  await settle();
  const refocus = async () => { act(() => { window.dispatchEvent(new Event("focus")); }); await settle(); };
  return { published, onReader, refocus };
}

it("does not publish a new translation snapshot when a recovery reads back the same translation", async () => {
  const reader = readerView(1);
  box.api!.handle("translateSnapshot", () => translationReply(reader, structuredClone(saved)));
  const { published, refocus } = await mount(reader);
  const before = published.at(-1)!;
  const data = before.data;
  expect(data?.ready).toBe(true);
  await refocus();
  expect(box.api!.callCount("translateSnapshot")).toBe(2);
  expect(published.at(-1)!.data).toBe(data);
  expect(published.at(-1)).toEqual(before);
  // 读回的译文真的变了才换对象。
  box.api!.handle("translateSnapshot", () => translationReply(reader, { ...structuredClone(saved), seq: 5, title: "Retitled" }));
  await refocus();
  expect(published.at(-1)!.data).not.toBe(data);
  expect(published.at(-1)!.data?.title).toBe("Retitled");
});

it("leaves the reading session alone when the host returns the same article without a translation", async () => {
  const reader = readerView(1);
  box.api!.handle("translateSnapshot", () => translationReply(structuredClone(reader)));
  const { onReader, refocus } = await mount(reader);
  await refocus();
  expect(box.api!.callCount("translateSnapshot")).toBe(2);
  expect(onReader).not.toHaveBeenCalled();
  // 宿主带回新存的译文或新的正文版本时照常更新。
  const stored = readerView(1, { translation_ready: true, translated_title: "Stored", translated_document: reader.document });
  box.api!.handle("translateSnapshot", () => translationReply(stored));
  await refocus();
  expect(onReader).toHaveBeenCalledWith(stored);
});
