/**
 * 列表标题自动翻译的前端队列：卡片渲染时登记还没有译文的外文标题，按批交给后端，结果放在内存里。
 * 同一时间只有一批在途。没翻出来的按递增间隔重试几次，再不行这次运行内不再问；后端说暂停
 * （预算用完、没配置、没开、服务拒绝）时停一段时间。重试或暂停到期时 `round` 加一，
 * 还在屏幕上的卡片据此重新登记，看不到的不预取。
 * 后端会把译文存库，下次列表查询直接带回来，这里只补刚翻出来、列表还没重查的。
 */
import { useEffect, useSyncExternalStore } from "react";
import { TITLE_TRANSLATE_BATCH, type ArticleView } from "../bindings";
import { api } from "./api";
import { pageShown, subscribePresence } from "./presence";

const PAUSE_MS = 10 * 60_000;
const DEBOUNCE_MS = 120;
/** 第 n 次失败后隔多久再试；用完后这次运行内不再请求。 */
const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000];

type Transport = (ids: number[]) => ReturnType<typeof api.translateTitles>;

type PresenceSource = {
  isShown: () => boolean;
  subscribe: (cb: () => void) => () => void;
};

export function createTitleTranslations(
  send: Transport = (ids) => api.translateTitles(ids),
  now = () => Date.now(),
  presence: PresenceSource = { isShown: pageShown, subscribe: subscribePresence },
) {
  const titles = new Map<number, string>();
  /** 不再请求的：后端说不生效，或重试次数用完。 */
  const settled = new Set<number>();
  /** 失败过、等下次重试的：失败次数与最早可重试的时间。 */
  const failures = new Map<number, { count: number; at: number }>();
  const queue = new Set<number>();
  /** 正在本批请求里的文章，避免在途时被重试唤醒或重挂载重复入队。 */
  const active = new Set<number>();
  const listeners = new Set<() => void>();
  let inflight = false;
  let pausedUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 每次 `reset` 加一，丢弃迟到的回复。 */
  let generation = 0;
  /** 卡片重新登记的信号：`reset`、暂停/重试到期或窗口回到前台时加一。 */
  let round = 0;
  let visible = presence.isShown();

  const emit = () => { for (const listener of listeners) listener(); };
  const schedule = () => {
    if (!presence.isShown() || timer !== undefined || inflight || queue.size === 0) return;
    timer = setTimeout(() => { timer = undefined; void flush(); }, DEBOUNCE_MS);
  };
  /** 在下一个到期时刻（暂停结束或最早的重试）唤醒屏幕上的卡片；窗口隐藏时不挂定时器。 */
  const arm = () => {
    clearTimeout(wakeTimer); wakeTimer = undefined;
    if (!presence.isShown()) return;
    const t = now();
    let next = pausedUntil > t ? pausedUntil : Infinity;
    if (next === Infinity) {
      for (const failure of failures.values()) if (failure.at > t && failure.at < next) next = failure.at;
    }
    if (next === Infinity) return;
    wakeTimer = setTimeout(() => { wakeTimer = undefined; round++; emit(); arm(); }, next - t);
  };
  const stopPresence = presence.subscribe(() => {
    const shown = presence.isShown();
    if (shown === visible) return;
    visible = shown;
    if (!shown) {
      clearTimeout(timer); timer = undefined;
      clearTimeout(wakeTimer); wakeTimer = undefined;
      return;
    }
    round++;
    emit();
    arm();
    schedule();
  });
  const fail = (ids: Iterable<number>) => {
    for (const id of ids) {
      const count = (failures.get(id)?.count ?? 0) + 1;
      if (count > RETRY_MS.length) { failures.delete(id); settled.add(id); continue; }
      failures.set(id, { count, at: now() + RETRY_MS[count - 1] });
    }
  };
  async function flush() {
    if (!presence.isShown() || inflight || queue.size === 0) return;
    if (now() < pausedUntil) { queue.clear(); return; }
    const ids = [...queue].slice(0, TITLE_TRANSLATE_BATCH);
    for (const id of ids) { queue.delete(id); active.add(id); }
    const started = generation;
    inflight = true;
    try {
      const reply = await send(ids);
      if (started !== generation) return;
      for (const item of reply.titles) { titles.set(item.id, item.title); failures.delete(item.id); }
      const failed = new Set(reply.failed);
      fail(failed);
      if (reply.paused) {
        // 暂停时没轮到的不算失败：暂停结束后还在屏幕上的卡片会再登记。
        pausedUntil = now() + PAUSE_MS;
        queue.clear();
      } else {
        // 既没译文也没失败的是已经不生效的，这次运行内不再问。
        for (const id of ids) if (!titles.has(id) && !failed.has(id)) { failures.delete(id); settled.add(id); }
      }
      arm();
      if (reply.titles.length) emit();
    } catch {
      if (started === generation) { fail(ids); arm(); }
    } finally {
      if (started === generation) { active.clear(); inflight = false; schedule(); }
    }
  }

  return {
    /** 登记一条需要译文的标题；窗口隐藏、已翻过、不再请求、在途、正在排队、暂停中或还没到重试时间的忽略。 */
    request(id: number) {
      if (!presence.isShown()) return;
      if (titles.has(id) || settled.has(id) || queue.has(id) || active.has(id)) return;
      const t = now();
      if (t < pausedUntil || t < (failures.get(id)?.at ?? 0)) return;
      queue.add(id);
      schedule();
    },
    get: (id: number) => titles.get(id),
    round: () => round,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() {
      stopPresence();
      clearTimeout(timer); timer = undefined;
      clearTimeout(wakeTimer); wakeTimer = undefined;
    },
    /** 设置变了（开关、目标语言、服务）：清掉失败与暂停记录，已到的译文作废。 */
    reset() {
      generation++; round++;
      clearTimeout(timer); timer = undefined;
      clearTimeout(wakeTimer); wakeTimer = undefined;
      titles.clear(); settled.clear(); failures.clear(); queue.clear(); active.clear();
      inflight = false; pausedUntil = 0;
      emit();
    },
  };
}

export type TitleTranslationStore = ReturnType<typeof createTitleTranslations>;
export const titleTranslations = createTitleTranslations();

/** 卡片要显示的标题：标题自动翻译生效时先用列表带回的译文，没有就登记并等队列补上。 */
export function useDisplayTitle(row: Pick<ArticleView, "id" | "title" | "title_lang" | "title_translation">, store: TitleTranslationStore = titleTranslations) {
  const needs = !!row.title_lang && !row.title_translation;
  const round = useSyncExternalStore(store.subscribe, () => (needs && !store.get(row.id) ? store.round() : 0));
  useEffect(() => { if (needs) store.request(row.id); }, [needs, row.id, store, round]);
  const fetched = useSyncExternalStore(store.subscribe, () => (needs ? store.get(row.id) : undefined));
  const translated = row.title_lang ? row.title_translation || fetched : undefined;
  return { title: translated || row.title, translated: !!translated, lang: row.title_lang ?? undefined };
}
