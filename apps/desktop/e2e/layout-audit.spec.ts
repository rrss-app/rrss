import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "./fixtures";
import { installMockHost, settingsTab } from "./mockHost";

// 多语言布局检查：同一份模拟数据先用中文、再用英文走主路径，每个画面在页面里扫出换行、控件折行、截断与溢出，
// 以中文为基线做差。同一位置的同一种问题中文已经有的不算；英文里新出现的就是译文变长撑坏的布局。
// 宽度取默认窗口 1280 与最小窗口 880（tauri.conf.json 的 minWidth）。设计上允许换行或省略的地方登记在 ALLOWED。
// 失败时报告与问题位置的截图写到 test-results/layout-audit/。
// 伪本地化（en-XA，比英文再长约 40%）只出报告、不判失败，用来提前找最紧的地方：
//   RRSS_LAYOUT_AUDIT_PSEUDO=1 pnpm --dir apps/desktop test:e2e e2e/layout-audit.spec.ts

const OUT = "../../test-results/layout-audit";
const WIDTHS = [1280, 880];
const SETTINGS = ["subscribe", "web", "rules", "memory", "model", "assistant", "translate", "diagnostics", "storage", "advanced"];

type Kind = "wrap" | "multiline" | "ellipsis" | "clipped" | "placeholder" | "offscreen" | "escapes";
type Finding = { kind: Kind; path: string; text: string; detail: string };

/** 设计上允许随译文变长而换行或省略的地方；selector 匹配出问题的元素本身。省略的地方要能悬停看到全文。 */
const ALLOWED: { kind: Kind; selector: string; why: string }[] = [
  // 正文、标题、摘要、地址等内容按版面截断或换行，旁边的界面文字变长只会让它们少显示几个字。
  { kind: "ellipsis", selector: ".feeds-item-summary, .feed-row .url", why: "content truncates by design" },
  // 相近报道的说明先于标题省略，带 title。
  { kind: "ellipsis", selector: ".cluster-note", why: "secondary note shrinks first and carries a title" },
  { kind: "wrap", selector: ".settings-section-meta", why: "section title and its hint flow onto separate lines" },
  // 句式编辑行按「当…包含…」与「加 / 减多少分」两段换行，提交键靠右。
  { kind: "wrap", selector: ".rule-composer", why: "sentence composer wraps between phrases" },
  { kind: "wrap", selector: ".health-bar, .memory-card", why: "notice and card actions drop below the text" },
  { kind: "multiline", selector: ".settings-fold-head", why: "fold summary is right-aligned text that wraps" },
];

/** 在页面里跑：返回当前画面的布局问题。path 只由标签、类名与序号组成，不含文字，两种语言可以对齐。 */
function auditInPage(allowed: { kind: string; selector: string }[]): Finding[] {
  const out: Finding[] = [];
  const shown = (el: Element) => {
    const box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return false;
    if (el.closest("[hidden],[aria-hidden=true],[inert]")) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && Number(style.opacity) > 0.05;
  };
  const pathOf = (el: Element) => {
    const parts: string[] = [];
    for (let cur: Element | null = el; cur && cur !== document.body; cur = cur.parentElement) {
      const classes = [...cur.classList].slice(0, 2).join(".");
      const index = cur.parentElement ? [...cur.parentElement.children].indexOf(cur) : 0;
      parts.unshift(`${cur.tagName.toLowerCase()}${classes ? `.${classes}` : ""}:${index}`);
    }
    return parts.join(">");
  };
  const ownText = (el: Element) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue!.trim());
  const label = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const add = (el: Element, kind: Kind, detail: string, text = label(el)) => {
    if (allowed.some((rule) => rule.kind === kind && el.matches(rule.selector))) return;
    out.push({ kind, path: pathOf(el), text, detail });
  };
  const lineCount = (el: Element, lineHeight: number) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = [...range.getClientRects()].filter((r) => r.width > 1).map((r) => r.top).sort((a, b) => a - b);
    return tops.reduce<number[]>((lines, top) => (lines.length && top - lines[lines.length - 1] < lineHeight * 0.6 ? lines : [...lines, top]), []).length;
  };
  const CONTROL = "button, [role=tab], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], .tab, .chip, .badge, th, .nav-item, .meta-tag";

  for (const el of document.body.querySelectorAll("*")) {
    if (!shown(el)) continue;
    const style = getComputedStyle(el);

    // 换行：横排、允许换行的 flex 容器，子项排成了多行。
    if (style.display.endsWith("flex") && style.flexWrap !== "nowrap" && !style.flexDirection.startsWith("column")) {
      let rows = 0;
      let bottom = -Infinity;
      for (const child of el.children) {
        const position = getComputedStyle(child).position;
        if (!shown(child) || position === "absolute" || position === "fixed") continue;
        const box = child.getBoundingClientRect();
        if (box.top >= bottom - 1) { rows++; bottom = box.bottom; } else bottom = Math.max(bottom, box.bottom);
      }
      if (rows > 1) add(el, "wrap", `${rows} rows`);
    }

    // 控件折行：按钮、页签、菜单项等应当一行的文字排成了多行。
    if (el.matches(CONTROL) && label(el)) {
      const lines = lineCount(el, parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.3);
      if (lines > 1) add(el, "multiline", `${lines} lines`);
    }

    // 截断：自带文字的元素内容比盒子宽并被裁掉（省略号或硬裁）。
    if (ownText(el) && el.scrollWidth > el.clientWidth + 1 && style.overflowX !== "visible") {
      add(el, style.textOverflow === "ellipsis" ? "ellipsis" : "clipped", `${el.scrollWidth}px in ${el.clientWidth}px`);
    }

    // 占位符放不下。
    if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.placeholder && !el.value) {
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = style.font;
      const room = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const need = context.measureText(el.placeholder).width;
      if (need > room + 1) add(el, "placeholder", `${Math.round(need)}px in ${Math.round(room)}px`, el.placeholder);
    }

    // 溢出：自带文字的元素伸出窗口，或伸出会裁剪它的最近祖先。
    if (ownText(el)) {
      const box = el.getBoundingClientRect();
      if (box.right > innerWidth + 1) add(el, "offscreen", `right edge ${Math.round(box.right)} > ${innerWidth}`);
      for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
        const clip = getComputedStyle(parent);
        if (clip.overflowX === "visible" && clip.overflowY === "visible") continue;
        if (clip.overflowX === "auto" || clip.overflowX === "scroll") break;
        const frame = parent.getBoundingClientRect();
        if (box.right > frame.right + 1 || box.left < frame.left - 1) add(el, "escapes", `outside ${pathOf(parent).split(">").pop()}`);
        break;
      }
    }
  }
  return out;
}

async function openApp(page: Page, language: string, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await installMockHost(page, { settingValues: { ui_language: language } });
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(language);
  await expect(page.getByRole("article").first()).toBeVisible();
}

/** 等画面稳定：字体就绪、鼠标停在窗口三键上（不触发卡片悬停与左缘抽屉）、DOM 连续两次取样不变。 */
async function settle(page: Page) {
  await page.mouse.move(page.viewportSize()!.width - 2, 2);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const sample = () => page.evaluate(() => `${document.body.getElementsByTagName("*").length}:${document.body.textContent!.length}`);
  await expect.poll(async () => {
    const before = await sample();
    await page.waitForTimeout(80);
    return before === await sample();
  }).toBe(true);
}

async function walk(page: Page, record: (screen: string) => Promise<void>) {
  const visit = async (screen: string) => { await settle(page); await record(screen); };
  await visit("focus");
  await page.getByRole("article").first().click();
  await expect(page.locator(".drawer.reader")).toBeVisible();
  await visit("reader");
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+k");
  await expect(page.locator(".command-palette")).toBeVisible();
  await visit("search");
  await page.keyboard.press("Escape");

  await page.locator(".sidebar-foot button").first().click();
  const settings = page.locator(".settings-drawer");
  await expect(settings).toBeVisible();
  for (const id of SETTINGS) {
    await settingsTab(settings, id).click();
    await visit(`settings-${id}`);
  }
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  const nav = page.locator(".sidebar .nav > button.nav-item:not(.nav-column)");
  // 订阅视图会把侧栏换成订阅树，放到最后。
  for (const [index, screen] of [[2, "digest"], [3, "chat"], [1, "feeds"]] as const) {
    await nav.nth(index).click();
    await visit(screen);
  }
}

/** 截下问题所在的位置：按 path 找回元素、滚到视野里，四周留一点上下文。 */
async function cropAt(page: Page, path: string, file: string) {
  const box = await page.evaluate((steps) => {
    let el: Element | undefined = document.body;
    for (const step of steps.split(">")) el = el?.children[Number(step.slice(step.lastIndexOf(":") + 1))];
    if (!el) return null;
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  }, path);
  const view = page.viewportSize()!;
  if (!box) return page.screenshot({ path: file, animations: "disabled" });
  const left = Math.max(0, box.x - 24);
  const top = Math.max(0, box.y - 24);
  const right = Math.min(view.width, box.x + box.width + 24);
  const bottom = Math.min(view.height, box.y + box.height + 24);
  if (right - left < 1 || bottom - top < 1) return page.screenshot({ path: file, animations: "disabled" });
  return page.screenshot({ path: file, animations: "disabled", clip: { x: left, y: top, width: right - left, height: bottom - top } });
}

/** 先走一遍中文取基线，再用另一种语言走同一条路，记下基线里没有的问题并截下所在位置。 */
async function compare(page: Page, otherPage: Page, language: string, width: number) {
  const baseline = new Map<string, Set<string>>();
  await openApp(page, "zh-CN", width);
  await walk(page, async (screen) => {
    const found = await page.evaluate(auditInPage, ALLOWED);
    baseline.set(screen, new Set(found.map((f) => `${f.kind}|${f.path}`)));
  });

  const dir = `${OUT}/${language}-${width}`;
  rmSync(dir, { recursive: true, force: true });
  const fresh = new Map<string, Finding & { screen: string; crop: string }>();
  await openApp(otherPage, language, width);
  await walk(otherPage, async (screen) => {
    const found = await otherPage.evaluate(auditInPage, ALLOWED);
    for (const finding of found) {
      const key = `${finding.kind}|${finding.path}`;
      if (baseline.get(screen)?.has(key) || fresh.has(key)) continue;
      const crop = `${dir}/${screen}-${fresh.size + 1}-${finding.kind}.png`;
      mkdirSync(dir, { recursive: true });
      await cropAt(otherPage, finding.path, crop);
      fresh.set(key, { ...finding, screen, crop });
    }
  });

  const lines = [...fresh.values()].map((f) => `${f.screen}: ${f.kind} (${f.detail}) "${f.text}"\n    at ${f.path.split(">").slice(-3).join(" > ")}\n    crop ${f.crop}`);
  if (lines.length) writeFileSync(`${dir}/report.txt`, lines.join("\n") + "\n");
  return lines;
}

for (const width of WIDTHS) {
  test(`English layout at ${width}px has no wraps, truncation or overflow beyond the Chinese baseline`, async ({ page, browser }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext();
    try {
      const problems = await compare(page, await context.newPage(), "en", width);
      expect(problems, `English layout problems at ${width}px (crops in test-results/layout-audit/en-${width}/):\n${problems.join("\n")}`).toEqual([]);
    } finally {
      await context.close();
    }
  });
}

test("pseudo-localized layout report", async ({ browser }) => {
  test.skip(!process.env.RRSS_LAYOUT_AUDIT_PSEUDO, "report only, run by hand");
  test.setTimeout(180_000);
  // 模拟宿主装在页面的初始化脚本里，换宽度重走时两种语言都开新上下文。
  for (const width of WIDTHS) {
    const contexts = [await browser.newContext(), await browser.newContext()];
    try {
      await compare(await contexts[0].newPage(), await contexts[1].newPage(), "en-XA", width);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  }
});
