// PERF_MEMORY=1 flock /tmp/rrss-port-1431.lock pnpm --dir apps/desktop test:perf:daily --repeat-each=3
// PERF_HEAP=1 额外保存关闭后的快照。每轮结果位于 test-results/f0-2/playwright/ 下。
// PERF_VIEWS=1 复测十轮栏目切换。PERF_OMIT_FONT=sans|400|600|all 仅供字体归因，回退会改变排版。
// Chromium 离线诊断。各类分配有重叠，不能相加或换算成 Windows 私有工作集。
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { generateScene } from "./generate";
import { createPerfHostFactory, sceneToHostPayload } from "./host";
import { installNetworkGuard } from "./harness";
import { LONG_ARTICLE_TITLE, PERF_ORIGIN, selectedScenes, type SceneName } from "./scenes";

type DumpEvent = {
  pid: number;
  name: string;
  args: {
    name?: string;
    dumps?: {
      process_totals?: { private_footprint_bytes?: string };
      allocators?: Record<string, { attrs?: { size?: { value: string } } }>;
    };
  };
};

const mib = (bytes: number) => Math.round(bytes / 1048576 * 100) / 100;

const omitFont = process.env.PERF_OMIT_FONT || "";
if (omitFont && !["sans", "400", "600", "all"].includes(omitFont)) {
  throw new Error("PERF_OMIT_FONT must be sans, 400, 600 or all");
}

async function memoryDump(client: CDPSession) {
  const events: DumpEvent[] = [];
  const collect = ({ value }: { value: unknown[] }) => {
    for (const event of value as DumpEvent[]) {
      if (event.args?.dumps || event.name === "process_name") events.push(event);
    }
  };
  client.on("Tracing.dataCollected", collect);
  try {
    await client.send("Tracing.start", {
      traceConfig: { includedCategories: ["disabled-by-default-memory-infra"], excludedCategories: ["*"] },
      transferMode: "ReportEvents",
    });
    try {
      const result = await client.send("Tracing.requestMemoryDump", { levelOfDetail: "detailed" });
      expect(result.success).toBe(true);
    } finally {
      const done = new Promise<void>(resolve => client.once("Tracing.tracingComplete", () => resolve()));
      await client.send("Tracing.end");
      await done;
    }
  } finally {
    client.off("Tracing.dataCollected", collect);
  }
  function readProcess(role: string) {
    const ids = new Set(events.filter(e => e.name === "process_name" && e.args.name === role).map(e => e.pid));
    expect(ids.size, role).toBe(1);
    const dumps = events.filter(e => ids.has(e.pid)).map(e => e.args.dumps);
    const privateBytes = dumps.find(d => d?.process_totals)?.process_totals?.private_footprint_bytes;
    const allocators = dumps.find(d => d?.allocators)?.allocators;
    if (!privateBytes || !allocators) throw new Error("Missing memory-infra data for " + role);
    return {
      footprint: mib(parseInt(privateBytes, 16)),
      size(path: string) {
        const hex = allocators[path]?.attrs?.size?.value;
        return hex ? mib(parseInt(hex, 16)) : null;
      },
    };
  }
  const renderer = readProcess("Renderer");
  const gpu = readProcess("GPU Process");
  return {
    rendererMiB: renderer.footprint, gpuProcessMiB: gpu.footprint,
    tilesMiB: renderer.size("cc/tile_memory"), blinkMiB: renderer.size("blink_gc"),
    sharedImagesMiB: gpu.size("gpu/shared_images"),
  };
}

// 在测试进程里保留场景全量数据和 IPC 记录，渲染器只收到实际请求的页面。
async function installHost(page: Page, scene: SceneName) {
  const payload = sceneToHostPayload(generateScene(scene));
  const host = createPerfHostFactory(payload);
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let exposure = 0;
  await page.exposeFunction("memoryInvoke", async (command: string, args: Record<string, unknown> = {}) => {
    switch (command) {
      case "focus_stream":
        await ready;
        break;
      case "feed_counts":
        return { feeds: [], folders: [], total: payload.articles.filter(row => !row.read).length };
      case "feeds_page":
        return { scope: "all", articles: payload.articles.slice(0, payload.pageSize), hidden_count: 0, next_cursor: null, has_more: false };
      case "reading_speeds":
        return { chinese_original: null, chinese_translated: null, english_original: null, english_translated: null };
      case "record_exposures":
        return (args.records as unknown[]).map(() => ++exposure);
      case "record_article_events":
      case "record_read_sessions":
        return (args.records as unknown[]).length;
      case "prefetch_embed_covers":
        return null;
    }
    return host.invoke(command, args);
  });
  await page.addInitScript(() => {
    let nextId = 0;
    const callbacks = new Map<number, unknown>();
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener: (_event: string, id: number) => callbacks.delete(id),
      },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        transformCallback(callback: unknown) {
          callbacks.set(++nextId, callback);
          return nextId;
        },
        invoke: Reflect.get(window, "memoryInvoke"),
      },
    });
  });
  return { host, release };
}

for (const scene of selectedScenes(process.env.PERF_SCENE || "daily")) {
  for (const scale of [1, 2]) {
    test.describe(scene + " DPR " + scale, () => {
      test.use({ deviceScaleFactor: scale, viewport: { width: 1280, height: 800 } });
      test("renderer memory", async ({ page, browser }, info) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        const network = await installNetworkGuard(page, PERF_ORIGIN);
        if (omitFont) {
          const suffix = omitFont === "all" ? "*" : "*" + omitFont;
          await page.route(PERF_ORIGIN + "/assets/rrss-" + suffix + ".woff2", route => route.abort());
        }
        const { host, release } = await installHost(page, scene);
        const client = await page.context().newCDPSession(page);
        let layers: { width: number; height: number; drawsContent: boolean }[] = [];
        client.on("LayerTree.layerTreeDidChange", event => { layers = event.layers ?? []; });
        async function readSample(stage: string) {
          await page.waitForTimeout(750);
          const fonts = await page.evaluate(async () => {
            await document.fonts.ready;
            return Array.from(document.fonts)
              .filter(face => face.status === "loaded")
              .map(face => face.family + " " + face.weight).sort();
          });
          const before = await client.send("Runtime.getHeapUsage");
          await client.send("HeapProfiler.collectGarbage");
          const heap = await client.send("Runtime.getHeapUsage");
          const dom = await client.send("Memory.getDOMCounters");
          const bodyAlive = await page.evaluate(() => {
            const body = Reflect.get(window, "lastReaderBody") as WeakRef<Element> | undefined;
            return body ? !!body.deref() : null;
          });
          const drawing = layers.filter(layer => layer.drawsContent && layer.width && layer.height);
          return {
            stage, heapBeforeGcMiB: mib(before.usedSize), heapMiB: mib(heap.usedSize),
            ...dom, fonts, bodyAlive, layers: drawing.length, ...await memoryDump(client),
          };
        }
        const rows: Awaited<ReturnType<typeof readSample>>[] = [];
        async function sample(stage: string) {
          const row = await readSample(stage);
          console.log(JSON.stringify(row));
          rows.push(row);
        }

        // 保持同一文档与同一组测试桥，逐层加载实际构建的 CSS 和脚本。
        await page.route(PERF_ORIGIN + "/", async route => {
          const response = await route.fetch();
          const html = await response.text();
          const shell = html.replace(/<script[^>]*src="\.\/assets\/index\.js"><\/script>/g, "")
            .replace(/<link[^>]*stylesheet[^>]*>/g, "");
          await route.fulfill({ response, body: shell });
        });
        await page.goto("/");
        await client.send("LayerTree.enable");
        expect(await page.evaluate(() => document.styleSheets.length)).toBe(0);
        await sample("blank");
        const stylesheet = await page.addStyleTag({ url: "./assets/style.css" });
        await stylesheet.dispose();
        await sample("css");
        const script = await page.addScriptTag({ url: "./assets/index.js" });
        await script.dispose();
        const nav = page.locator(".nav > button.nav-item:not(.nav-column)");
        const focus = nav.first();
        await focus.waitFor();
        await sample("shell");
        release();
        const article = page.getByRole("article", { name: LONG_ARTICLE_TITLE, exact: true });
        await article.waitFor();
        await sample("focus");
        // 各次采样都回到同一篇焦点卡片，排除当前页面不同带来的绘制差异。
        const viewCycles = process.env.PERF_VIEWS === "1" ? 10 : 1;
        for (let cycle = 1; cycle <= viewCycles; cycle++) {
          await nav.nth(1).click();
          await page.locator(".feeds-item").first().waitFor();
          await page.locator(".feeds-back").click();
          await article.waitFor();
          if (cycle === 1) await sample("afterFeeds");
          await nav.nth(2).click();
          await page.locator(".digest-doc[data-digest-id]").first().waitFor();
          await focus.click();
          await article.waitFor();
          if (cycle === 1) await sample("afterDigest");
          await page.locator(".thread-list .thread-item:not(.new-thread)").first().click();
          await page.locator(".chat-pane .bubble").first().waitFor();
          await focus.click();
          await article.waitFor();
          if (cycle === 1) await sample("visited");
          if (cycle === 5 || cycle === 10) await sample("visited" + cycle);
        }
        for (let cycle = 1; cycle <= 10; cycle++) {
          await article.click();
          await page.locator(".drawer.reader [data-block-id]").first().waitFor();
          await page.evaluate(() => {
            const body = document.querySelector(".drawer.reader .drawer-body");
            if (!body) throw new Error("Missing reader body");
            Reflect.set(window, "lastReaderBody", new WeakRef(body));
          });
          if (cycle === 1) await sample("reader");
          await page.keyboard.press("Escape");
          await page.locator(".drawer.reader").waitFor({ state: "detached" });
          if ([1, 5, 10].includes(cycle)) await sample("closed" + cycle);
        }
        // 堆快照本身会抬高进程占用，仅在最后一轮采样结束后按需抓取。
        if (process.env.PERF_HEAP === "1") {
          const chunks: string[] = [];
          client.on("HeapProfiler.addHeapSnapshotChunk", ({ chunk }) => chunks.push(chunk));
          await client.send("HeapProfiler.takeHeapSnapshot");
          await writeFile(info.outputPath("closed.heapsnapshot"), chunks.join(""));
        }
        expect([...new Set(host.audit().unexpected)]).toEqual([]);
        expect(errors).toEqual([]);
        expect(network.blocked).toEqual([]);
        const result = { scene, scale, omitFont, viewCycles, browser: browser.version(), rows };
        await writeFile(info.outputPath("memory.json"), JSON.stringify(result, null, 2));
        expect(rows.find(row => row.stage === "reader")?.bodyAlive).toBe(true);
        expect(rows.find(row => row.stage === "closed10")?.bodyAlive).toBe(false);
      });
    });
  }
}
