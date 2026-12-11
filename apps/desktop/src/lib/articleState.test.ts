import { expect, it, vi } from "vitest";
import { deferred } from "../test/deferred";
import { createArticleState, type ArticleChange, type RowField } from "./articleState";

const ALL: readonly RowField[] = ["read", "starred", "feedback"];
const PLAIN: readonly RowField[] = ["read", "starred"];
const row = (id: number, extra: { row_kind?: number; read?: boolean; starred?: boolean; feedback?: number } = {}) =>
  ({ id, row_kind: 0, read: false, starred: false, ...extra });

it("merges only known fields onto article rows and keeps untouched rows and arrays as they are", () => {
  const store = createArticleState();
  const rows = [row(1), row(2), row(3), { ...row(4), row_kind: 1 }];
  expect(store.mergeRows(rows, ALL)).toBe(rows);

  store.set(2, { read: true, feedback: -1 });
  store.set(4, { starred: true });
  store.set(3, { collected: true });
  const merged = store.mergeRows(rows, ALL);
  expect(merged).not.toBe(rows);
  expect(merged[0]).toBe(rows[0]);
  expect(merged[1]).toEqual({ ...rows[1], read: true, feedback: -1 });
  // A cluster header shares the id space with articles; it is never an article row.
  expect(merged[3]).toBe(rows[3]);
  expect(merged[2]).toBe(rows[2]);
  expect(store.get(3)).toEqual({ collected: true });
  // Same rows and same state give the same result; lists without ratings never get one.
  expect(store.mergeRows(rows, ALL)).toBe(merged);
  expect(store.mergeRows(rows, PLAIN)[1]).toEqual({ ...rows[1], read: true });

  // Rating 0 means none: it clears the row's mark.
  store.set(2, { feedback: 0 });
  expect(store.mergeRows([row(2, { feedback: 1 })], ALL)[0].feedback).toBeUndefined();
});

it("reports each real change once with its kind and ignores repeats", () => {
  const store = createArticleState();
  const seen: ArticleChange[][] = [];
  const stop = store.subscribe((changes) => seen.push([...changes]));
  store.set(1, { read: true });
  store.set(1, { read: true });
  store.setMany([1, 2], { read: true });
  store.set(1, { starred: true, read: true });
  stop();
  store.set(1, { read: false });
  expect(seen).toEqual([
    [{ id: 1, patch: { read: true }, kind: "write" }],
    [{ id: 2, patch: { read: true }, kind: "bulk" }],
    [{ id: 1, patch: { starred: true }, kind: "write" }],
  ]);
  expect(store.get(1)).toEqual({ read: false, starred: true });
});

it("a server read corrects values written before it was sent, never ones written while it was in flight", async () => {
  const store = createArticleState();
  store.set(1, { read: true, starred: true });
  const seen: ArticleChange[][] = [];
  store.subscribe((changes) => seen.push([...changes]));

  const response = deferred<ReturnType<typeof row>[]>();
  const reading = store.sync(() => response.promise, (rows) => rows, PLAIN);
  store.set(1, { starred: false });
  response.resolve([row(1, { read: false, starred: true }), row(2, { read: true })]);
  await reading;
  // `read` was written before the request: the server wins. `starred` changed in flight: local wins.
  expect(store.get(1)).toEqual({ read: false, starred: false });
  // Articles never written here stay unknown; the rows carry them.
  expect(store.get(2)).toEqual({});
  expect(seen.at(-1)).toEqual([{ id: 1, patch: { read: false }, kind: "sync" }]);
});

it("writes go through the per-article order and record state only after the host accepted them", async () => {
  const store = createArticleState();
  const first = deferred<void>();
  const order: string[] = [];
  const one = store.write(1, { starred: true }, () => { order.push("first"); return first.promise; });
  const second = vi.fn(async () => { order.push("second"); });
  const two = store.write(1, { starred: false }, second);
  await Promise.resolve();
  expect(order).toEqual(["first"]);
  expect(store.get(1)).toEqual({});
  first.resolve();
  await one; await two;
  expect(order).toEqual(["first", "second"]);
  expect(store.get(1)).toEqual({ starred: false });

  await expect(store.write(2, { read: true }, () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
  expect(store.get(2)).toEqual({});
});

it("opens share the write order with every field: a rating waits for the open, which records read only once accepted", async () => {
  const store = createArticleState();
  const seen: ArticleChange[][] = [];
  store.subscribe((changes) => seen.push([...changes]));
  const opening = deferred<string>();
  const order: string[] = [];
  const open = store.open(1, () => { order.push("open"); return opening.promise; });
  // Opens of the same article still run side by side; explicit writes of any field wait for them.
  const again = store.open(1, async () => { order.push("open again"); return "again"; });
  const rate = store.write(1, { feedback: -1 }, async () => { order.push("rate"); });
  await Promise.resolve();
  expect(order).toEqual(["open", "open again"]);
  opening.resolve("view");
  expect(await open).toBe("view");
  await again; await rate;
  expect(order).toEqual(["open", "open again", "rate"]);
  expect(store.get(1)).toEqual({ read: true, feedback: -1 });
  expect(seen).toEqual([
    [{ id: 1, patch: { read: true }, kind: "write" }],
    [{ id: 1, patch: { feedback: -1 }, kind: "write" }],
  ]);

  await expect(store.open(2, () => Promise.reject(new Error("missing")))).rejects.toThrow("missing");
  expect(store.get(2)).toEqual({});
});
