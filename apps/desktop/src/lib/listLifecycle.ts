/**
 * 列表会话共用的时序小工具：请求代际、首次读取闸门、隐藏时延后的补拉。
 * 只管「何时读、结果还算不算数」，不持有列表数据；怎样读、读到后怎样合并由各会话决定。
 */

/** 请求代际：`next()` 开始新的一代，之前发出的请求回来时 `isCurrent` 为假，直接丢弃。 */
export type Generation = {
  /** 开始新的一代并返回它。 */
  next(): number;
  /** 当前代：发请求前记下，回来时用 `isCurrent` 核对。 */
  current(): number;
  isCurrent(gen: number): boolean;
  /** 这一代的读取已落地：列表内容属于它。 */
  markLoaded(gen: number): void;
  /** `gen`（缺省为当前代）仍是当前代，且它的读取已落地。 */
  isLoaded(gen?: number): boolean;
};

export function createGeneration(): Generation {
  let value = 0;
  let loaded = -1;
  return {
    next: () => ++value,
    current: () => value,
    isCurrent: (gen) => gen === value,
    markLoaded(gen) { if (gen === value) loaded = gen; },
    isLoaded: (gen = value) => gen === value && loaded === gen,
  };
}

/** 首次读取闸门：补拉与失效重读等首次读取结束（成功或失败）再发，不打断它读出的范围与筛选。还没开始首次读取时直接放行。 */
export type FirstRead = {
  /** 记下首次读取并原样返回；会话重新启动时以新的一次为准。 */
  track<T>(read: Promise<T>): Promise<T>;
  /** 首次读取结束；不会失败。 */
  settled(): Promise<void>;
};

export function createFirstRead(): FirstRead {
  let settled: Promise<void> = Promise.resolve();
  const done = () => undefined;
  return {
    track(read) {
      settled = read.then(done, done);
      return read;
    },
    settled: () => settled,
  };
}

/**
 * 隐藏只记脏：隐藏期间的失效只记下待补的同步方式（多次按 `merge` 合并，缺省取后到的），不发请求；
 * 切回可见后等 `ready`（通常是首次读取结束）再补拉一次。等待期间又隐藏则继续记着，下次可见再补。
 */
export type HiddenSync<M> = {
  /** 隐藏时记脏并返回 true；可见时返回 false，调用方照常立即同步。 */
  defer(mode: M): boolean;
  /** 一次完整读取已覆盖待补的同步（包括正等着 `ready` 的那次）。 */
  clear(): void;
  setVisible(on: boolean): void;
};

export function createHiddenSync<M>(options: {
  ready: () => Promise<unknown>;
  run: (mode: M) => void;
  merge?: (pending: M, next: M) => M;
}): HiddenSync<M> {
  const merge = options.merge ?? ((_pending: M, next: M) => next);
  let visible = true;
  let pending: { mode: M } | null = null;
  // 正在等 `ready` 的那次补拉；`clear()` 作废它，之后的补拉改等当时的 `ready`。
  const waits = createGeneration();
  let waiting = false;
  const fire = (token: number) => {
    if (!waits.isCurrent(token)) return;
    waiting = false;
    if (!visible || !pending) return;
    const { mode } = pending;
    pending = null;
    options.run(mode);
  };
  return {
    defer(mode) {
      if (visible) return false;
      pending = pending ? { mode: merge(pending.mode, mode) } : { mode };
      return true;
    },
    clear() { pending = null; waiting = false; waits.next(); },
    setVisible(on) {
      visible = on;
      if (!on || !pending || waiting) return;
      waiting = true;
      const token = waits.next();
      const done = () => fire(token);
      void options.ready().then(done, done);
    },
  };
}

/** 按优先级合并待补的同步方式：保留更高的一档，同档取后到的。 */
export const byRank = <M extends string>(rank: Readonly<Record<M, number>>) =>
  (pending: M, next: M): M => rank[next] >= rank[pending] ? next : pending;
