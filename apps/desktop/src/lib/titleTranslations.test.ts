import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TITLE_TRANSLATE_BATCH, type TitleTranslations } from "../bindings";
import { resetPresenceForTest, setWindowPresenceForTest } from "./presence";
import { createTitleTranslations } from "./titleTranslations";

const stores: Array<ReturnType<typeof createTitleTranslations>> = [];
beforeEach(() => { vi.useFakeTimers(); resetPresenceForTest(); });
afterEach(() => {
  while (stores.length) stores.pop()!.dispose();
  resetPresenceForTest();
  vi.useRealTimers();
});

function setup(reply: (ids: number[]) => Promise<TitleTranslations>) {
  const send = vi.fn(reply);
  const store = createTitleTranslations(send, () => Date.now());
  stores.push(store);
  return { store, send };
}

const settle = async () => { await vi.advanceTimersByTimeAsync(200); };
const minutes = async (n: number) => { await vi.advanceTimersByTimeAsync(n * 60_000); };
const done = (ids: number[]): TitleTranslations => ({ titles: ids.map((id) => ({ id, title: `T${id}` })), failed: [] });

it("batches requests, keeps one batch in flight and never asks twice", async () => {
  const { store, send } = setup(async (ids) => done(ids));
  const ids = Array.from({ length: TITLE_TRANSLATE_BATCH + 3 }, (_, i) => i + 1);
  for (const id of ids) store.request(id);
  store.request(1);
  await settle();
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0]).toHaveLength(TITLE_TRANSLATE_BATCH);
  expect(send.mock.calls[1][0]).toEqual(ids.slice(TITLE_TRANSLATE_BATCH));
  expect(store.get(1)).toBe("T1");
  store.request(1);
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
});

it("retries failed titles with growing delays, wakes visible cards, then gives up until reset", async () => {
  const { store, send } = setup(async (ids) => ({ titles: [], failed: ids }));
  // 模拟一张一直在屏幕上的卡片：每次 round 变化重新登记。
  store.subscribe(() => store.request(7));
  store.request(7);
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  store.request(7);
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  await minutes(1);
  expect(send).toHaveBeenCalledTimes(2);
  await minutes(3);
  expect(send).toHaveBeenCalledTimes(3);
  await minutes(11);
  expect(send).toHaveBeenCalledTimes(4);
  await minutes(60);
  expect(send).toHaveBeenCalledTimes(4);
  store.reset();
  await settle();
  expect(send).toHaveBeenCalledTimes(5);
});

it("treats a thrown command like a failed batch and keeps titles that were not applicable settled", async () => {
  let calls = 0;
  const { store, send } = setup(async () => {
    if (calls++ === 0) throw new Error("service down");
    return { titles: [{ id: 1, title: "T1" }], failed: [] };
  });
  store.request(1);
  store.request(2);
  await settle();
  await minutes(1);
  store.request(1);
  store.request(2);
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.get(1)).toBe("T1");
  await minutes(60);
  store.request(2);
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
});

it("pauses after the backend says so, keeps titles it already had and wakes cards when the pause ends", async () => {
  let paused = true;
  const { store, send } = setup(async (ids) => paused
    ? { titles: [{ id: 1, title: "已存" }], paused: "budget", failed: [] }
    : done(ids));
  store.request(1);
  store.request(2);
  await settle();
  expect(store.get(1)).toBe("已存");
  store.subscribe(() => store.request(2));
  store.request(2);
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  paused = false;
  await minutes(11);
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.get(2)).toBe("T2");
});

it("ignores duplicate requests while a batch is in flight", async () => {
  let resolveBatch!: (reply: TitleTranslations) => void;
  let call = 0;
  const { store, send } = setup((ids) => {
    if (call++ === 0) return new Promise<TitleTranslations>((resolve) => { resolveBatch = resolve; });
    return Promise.resolve(done(ids));
  });
  store.request(1);
  store.request(2);
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  // 批次仍在途时（如另一张卡唤醒或列表重挂载）再次登记，不应重复入队。
  store.request(1);
  store.request(2);
  resolveBatch({ titles: [{ id: 1, title: "T1" }], failed: [2] });
  await settle();
  expect(send).toHaveBeenCalledTimes(1);
  expect(store.get(1)).toBe("T1");
  // 到 30 秒退避后才重发 2，不再重发已译好的 1。
  store.subscribe(() => { store.request(1); store.request(2); });
  await minutes(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual([2]);
  expect(store.get(2)).toBe("T2");
});

it("does not wake for earlier failures while paused", async () => {
  let step = 0;
  const { store, send } = setup(async (ids) => {
    if (step === 0) { step = 1; return { titles: [], failed: ids }; }
    if (step === 1) { step = 2; return { titles: [], paused: "budget", failed: [] }; }
    return done(ids);
  });
  store.request(1);
  await settle();
  store.request(2);
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
  const woken = vi.fn(() => { store.request(1); store.request(2); });
  store.subscribe(woken);
  // 1 号的 30 秒重试已过，但仍处于 10 分钟暂停内，不应提前唤醒。
  await minutes(1);
  expect(woken).not.toHaveBeenCalled();
  expect(store.round()).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
  // 暂停结束后统一唤醒并重发。
  await minutes(10);
  expect(store.round()).toBe(1);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][0]).toEqual([1, 2]);
  expect(store.get(1)).toBe("T1");
  expect(store.get(2)).toBe("T2");
});

it("gates requests and retry timers while minimized or in tray, then bumps round on return", async () => {
  let failOnce = true;
  const { store, send } = setup(async (ids) => {
    if (failOnce) { failOnce = false; return { titles: [], failed: ids }; }
    return done(ids);
  });

  // Fail article 1 so a 30s retry wakeTimer is armed.
  store.request(1);
  await settle();
  expect(send).toHaveBeenCalledTimes(1);

  // Hide (minimized): clears wakeTimer and drops new registrations from cards mounted while hidden.
  setWindowPresenceForTest("minimized");
  expect(vi.getTimerCount()).toBe(0);
  store.request(2);
  await minutes(5);
  expect(send).toHaveBeenCalledTimes(1);

  // Cards subscribe to round and re-register on return to foreground.
  const mountedCards = [1, 2];
  let lastRound = store.round();
  store.subscribe(() => {
    if (store.round() !== lastRound) {
      lastRound = store.round();
      for (const id of mountedCards) store.request(id);
    }
  });

  setWindowPresenceForTest("shown");
  expect(store.round()).toBe(1);
  await settle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual([1, 2]);
  expect(store.get(1)).toBe("T1");
  expect(store.get(2)).toBe("T2");
});
