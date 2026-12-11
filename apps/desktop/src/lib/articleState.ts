import { useSyncExternalStore } from "react";
import { createArticleWriteOrder } from "./articleWriteOrder";

/** 文章上可变的纯状态。`feedback`：1 赞、-1 踩、0 无；`collected`：网页文章已收录（列表行不带）。 */
export type ArticleFields = { read: boolean; starred: boolean; feedback: number; collected: boolean };
/** 列表行与搜索结果上带的状态字段。 */
export type RowField = "read" | "starred" | "feedback";
/** 可合并状态的行；`row_kind` 非 0 的是组头，不是文章。行上缺 `feedback` 表示没有评分。 */
export type StateRow = { id: number; row_kind?: number; read?: boolean; starred?: boolean; feedback?: number };
/**
 * 一篇文章的状态变化。`write`：单篇写入（打开标已读、改回未读、收藏、评分）；`bulk`：批量标记；
 * `sync`：服务端读回校正了旧值。视图副作用只跟 `write`，与逐篇回写时的时机一致。
 */
export type ArticleChange = { id: number; patch: Partial<ArticleFields>; kind: "write" | "bulk" | "sync" };

type Field = keyof ArticleFields;
type Known = { value: boolean | number; at: number };
const FIELDS: readonly Field[] = ["read", "starred", "feedback", "collected"];
const isArticle = (row: StateRow) => (row.row_kind ?? 0) === 0;
const rowValue = (row: StateRow, field: RowField) => field === "feedback" ? row.feedback ?? 0 : row[field];

/**
 * 按文章 ID 托管的纯状态，焦点、栏目、订阅、搜索与阅读器读行时合并这一层，同一篇各处一致。
 * 只记本次运行里写过的文章；之后发出的读请求以服务端为准（写入都在宿主落库之后才记），
 * 读请求途中的写入仍以本地为准。这里不做视图副作用：重读列表、刷新未读数等由各列表在订阅回调里做。
 * 打开与单篇写入（已读、收藏、评分、收录）共用这里唯一的按文章写入顺序，应用里不另建写入顺序。
 */
export function createArticleState() {
  const entries = new Map<number, Partial<Record<Field, Known>>>();
  const listeners = new Set<(changes: readonly ArticleChange[]) => void>();
  const order = createArticleWriteOrder();
  const merged = new WeakMap<readonly StateRow[], { version: number; fields: readonly RowField[]; rows: StateRow[] }>();
  // 写入序号：读请求发出前取一次，结果只校正比它早的写入。
  let seq = 0;
  let version = 0;

  const emit = (changes: ArticleChange[]) => {
    if (!changes.length) return;
    version += 1;
    listeners.forEach((listener) => listener(changes));
  };

  function apply(ids: readonly number[], patch: Partial<ArticleFields>, kind: "write" | "bulk") {
    const at = ++seq;
    const changes: ArticleChange[] = [];
    for (const id of ids) {
      const entry = entries.get(id) ?? {};
      entries.set(id, entry);
      const changed: Record<string, boolean | number> = {};
      for (const field of FIELDS) {
        const value = patch[field];
        if (value === undefined) continue;
        if (entry[field]?.value !== value) changed[field] = value;
        entry[field] = { value, at };
      }
      if (Object.keys(changed).length) changes.push({ id, patch: changed as Partial<ArticleFields>, kind });
    }
    emit(changes);
  }

  function ingest(rows: readonly StateRow[], since: number, fields: readonly RowField[]) {
    const changes: ArticleChange[] = [];
    for (const row of rows) {
      const entry = isArticle(row) ? entries.get(row.id) : undefined;
      if (!entry) continue;
      const changed: Record<string, boolean | number> = {};
      for (const field of fields) {
        const known = entry[field];
        const value = rowValue(row, field);
        if (!known || known.at > since || value === undefined) continue;
        known.at = since;
        if (known.value !== value) changed[field] = known.value = value;
      }
      if (Object.keys(changed).length) changes.push({ id: row.id, patch: changed as Partial<ArticleFields>, kind: "sync" });
    }
    emit(changes);
  }

  function mergeRow<T extends StateRow>(row: T, fields: readonly RowField[]): T {
    const entry = isArticle(row) ? entries.get(row.id) : undefined;
    if (!entry) return row;
    let next: T | undefined;
    for (const field of fields) {
      const known = entry[field];
      if (!known || rowValue(row, field) === known.value) continue;
      next ??= { ...row };
      (next as Record<RowField, unknown>)[field] = field === "feedback" ? known.value || undefined : known.value;
    }
    return next ?? row;
  }

  return {
    subscribe(listener: (changes: readonly ArticleChange[]) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
    get(id: number): Partial<ArticleFields> {
      return Object.fromEntries(Object.entries(entries.get(id) ?? {}).map(([field, known]) => [field, known.value])) as Partial<ArticleFields>;
    },
    /** 已在宿主落库的单篇变化。 */
    set: (id: number, patch: Partial<ArticleFields>) => apply([id], patch, "write"),
    /** 已在宿主落库的批量标记（按范围、按组标已读及其撤销）。 */
    setMany: (ids: readonly number[], patch: Partial<ArticleFields>) => apply(ids, patch, "bulk"),
    /** 打开：宿主在打开时顺带标已读。与这篇的写入共用写入顺序（打开之间仍并发），成功后记已读。 */
    open<T>(id: number, request: () => Promise<T>): Promise<T> {
      return order.open(id, request).then((result) => { apply([id], { read: true }, "write"); return result; });
    },
    /** 单篇写入：经按文章的写入顺序提交，成功后再记入状态。 */
    write<T>(id: number, patch: Partial<ArticleFields>, request: () => Promise<T>): Promise<T> {
      return order.write(id, request).then((result) => { apply([id], patch, "write"); return result; });
    },
    /** 读服务端：结果里的行校正请求发出前写下的值。 */
    async sync<T>(request: () => Promise<T>, rows: (result: T) => readonly StateRow[], fields: readonly RowField[]): Promise<T> {
      const since = seq;
      const result = await request();
      ingest(rows(result), since, fields);
      return result;
    },
    /** 行合并：没变的行与数组原样返回；同一数组在状态不变时返回同一结果。 */
    mergeRows<T extends StateRow>(rows: T[], fields: readonly RowField[]): T[] {
      const hit = merged.get(rows);
      if (hit && hit.version === version && hit.fields === fields) return hit.rows as T[];
      let out: T[] | undefined;
      rows.forEach((row, index) => {
        const next = mergeRow(row, fields);
        if (next !== row) (out ??= rows.slice())[index] = next;
      });
      const result = out ?? rows;
      merged.set(rows, { version, fields, rows: result });
      return result;
    },
  };
}

export type ArticleState = ReturnType<typeof createArticleState>;

/** 应用内唯一的文章状态；测试可另建实例注入。 */
export const articleState = createArticleState();

/** 组件读行时合并文章状态；状态变化时重渲染。`fields` 须是稳定的常量。 */
export function useArticleRows<T extends StateRow>(rows: T[], fields: readonly RowField[], store: ArticleState = articleState): T[] {
  return useSyncExternalStore(store.subscribe, () => store.mergeRows(rows, fields));
}
