import { describe, expect, it } from "vitest";
import { latinPunctuation } from "./punctuation";

/** 把判定结果标成可读的样子：按西文宽度的标点前面加 `^`。 */
function marked(text: string): string {
  const marks = new Set(latinPunctuation(text));
  return Array.from(text, (ch, i) => (marks.has(i) ? `^${ch}` : ch)).join("");
}

describe("latin punctuation", () => {
  it("narrows apostrophes, quotes and ellipses in western text", () => {
    expect(marked("I can’t say “no”…")).toBe("I can^’t say ^“no^”^…");
    expect(marked("the ’90s and students’ books")).toBe("the ^’90s and students^’ books");
  });

  it("keeps full width next to CJK characters and punctuation", () => {
    expect(marked("他说“你好”……")).toBe("他说“你好”……");
    expect(marked("‘引号’，还有…")).toBe("‘引号’，还有…");
  });

  it("decides each mark by its neighbours inside mixed paragraphs", () => {
    expect(marked("他回复说 I can’t do it… 然后走了")).toBe("他回复说 I can^’t do it^… 然后走了");
  });

  it("gives both quotes of a pair the same width", () => {
    // 开引号贴着汉字，整对按中文；撇号不参与配对。
    expect(marked("他说“Hello, it’s me”")).toBe("他说“Hello, it^’s me”");
    expect(marked("“Rock’n’roll,” she said")).toBe("^“Rock^’n^’roll,^” she said");
  });

  it("falls back to the paragraph when a mark stands between spaces", () => {
    expect(marked("wait … what")).toBe("wait ^… what");
    expect(marked("等等 … 什么")).toBe("等等 … 什么");
  });

  it("returns nothing for text without ambiguous punctuation", () => {
    expect(latinPunctuation("plain 'ASCII' text 和中文")).toEqual([]);
  });
});
