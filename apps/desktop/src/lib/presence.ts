/**
 * 主窗口真实可见性的单一前端来源：合并宿主的 `window:presence`（shown / minimized / tray）
 * 与文档的 `document.visibilityState`。
 *
 * - Windows 上 `SetIsVisible(false/true)` 会触发 `visibilitychange`，与 `window:presence` 到达顺序不定；
 *   所有状态变更在此去重，消费者只看 `pageShown()` / `windowPresence()`。
 * - 进入托盘（`tray`）时立即暂停页面里正在播放的所有 `<audio>` / `<video>`，保留播放进度，不允许后台继续播放。
 */
import { api, onWindowPresence, type WindowPresence } from "./api";

let hostPresence: WindowPresence = "shown";
let hostEpoch = 0;
let lastShown = computeShown();
let lastPresence: WindowPresence = hostPresence;
let docListening = false;
const listeners = new Set<() => void>();

function computeShown(): boolean {
  if (hostPresence !== "shown") return false;
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  return true;
}

function pauseAllMedia(): void {
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLMediaElement>("audio, video")) {
    if (!el.paused && !el.ended) {
      try {
        el.pause();
      } catch {
        /* ignore media pause errors */
      }
    }
  }
}

function notifyIfChanged(): void {
  const shown = computeShown();
  const presence = hostPresence;
  const enteredTray = lastPresence !== "tray" && presence === "tray";
  if (shown === lastShown && presence === lastPresence) return;
  lastShown = shown;
  lastPresence = presence;
  if (enteredTray) pauseAllMedia();
  for (const cb of [...listeners]) cb();
}

function applyHostPresence(next: WindowPresence): void {
  hostEpoch += 1;
  hostPresence = next;
  notifyIfChanged();
}

function onVisibilityChange(): void {
  notifyIfChanged();
}

function ensureDocListener(): void {
  if (docListening || typeof document === "undefined") return;
  docListening = true;
  document.addEventListener("visibilitychange", onVisibilityChange);
}

/** 窗口真实可见（既不在托盘也不在最小化，且文档 visibilityState 为 visible）。 */
export function pageShown(): boolean {
  return computeShown();
}

/** 宿主报告的当前窗口状态（shown / minimized / tray）。 */
export function windowPresence(): WindowPresence {
  return hostPresence;
}

/** 订阅可见性或窗口状态变化（已对 visibilitychange 与 window:presence 去重）。 */
export function subscribePresence(cb: () => void): () => void {
  ensureDocListener();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 在真实应用入口启动：订阅宿主 `window:presence` 并主动查询一次初始状态防事件竞态。 */
export function startPresence(): () => void {
  ensureDocListener();
  let stopped = false;
  let unlisten: (() => void) | undefined;
  const startEpoch = hostEpoch;
  void onWindowPresence((next) => {
    if (!stopped) applyHostPresence(next);
  }).then((fn) => {
    if (stopped) fn();
    else unlisten = fn;
  }).catch(() => {});
  void api.windowPresence().then((initial) => {
    if (!stopped && hostEpoch === startEpoch) applyHostPresence(initial);
  }).catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
    unlisten = undefined;
  };
}

/** 仅供测试驱动宿主可见状态变化。 */
export function setWindowPresenceForTest(next: WindowPresence): void {
  ensureDocListener();
  applyHostPresence(next);
}

/** 仅供测试重置可见状态回 shown，不清除模块级持久订阅。 */
export function resetPresenceForTest(): void {
  hostEpoch += 1;
  hostPresence = "shown";
  lastShown = computeShown();
  lastPresence = "shown";
}
