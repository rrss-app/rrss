/**
 * 应用退出前收尾登记表：响应宿主的 `app:before-exit`，先执行各模块登记的收尾动作
 * （如阅读器以 `close` 结束当前会话），再 drain 写出信号队列，最后在 `finally` 里回执宿主。
 */
import { api, onBeforeExit } from "./api";
import { flushSignals } from "./signals";

type BeforeExitCallback = () => void | Promise<void>;

const callbacks = new Set<BeforeExitCallback>();
let pendingExit: Promise<void> | null = null;

/** 登记退出前回调（在信号写出前执行）；返回注销函数。 */
export function registerBeforeExit(cb: BeforeExitCallback): () => void {
  callbacks.add(cb);
  return () => {
    callbacks.delete(cb);
  };
}

/** 执行全部退出前回调、写出信号队列，并保证在 `finally` 里回执 `window_exit_ready`。 */
export function runBeforeExit(): Promise<void> {
  if (pendingExit) return pendingExit;
  pendingExit = (async () => {
    try {
      for (const cb of [...callbacks]) {
        try {
          await cb();
        } catch {
          /* best-effort cleanup before exit */
        }
      }
      await flushSignals();
    } finally {
      pendingExit = null;
      await api.windowExitReady().catch(() => {});
    }
  })();
  return pendingExit;
}

/** 在应用入口启动，监听宿主 `app:before-exit` 事件。 */
export function startBeforeExit(): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void onBeforeExit(() => {
    if (!stopped) void runBeforeExit();
  }).then((fn) => {
    if (stopped) fn();
    else unlisten = fn;
  }).catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
    unlisten = undefined;
  };
}
