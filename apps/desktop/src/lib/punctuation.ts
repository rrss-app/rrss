/**
 * 中西文共用的弯引号、撇号与省略号（U+2018 / 2019 / 201C / 201D / 2026）：Unicode 不分中西文，
 * 宽度由字体决定。中文字体默认画成全角，西文里的 `can’t` 会被撑开，所以按每个标点前后的字判断它
 * 属于哪种文字，不按整篇语言判断，中文段落里夹的西文句子也能分开处理。
 */
const AMBIGUOUS = /[\u2018\u2019\u201C\u201D\u2026]/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303F\uFF00-\uFFEF]/u;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/u;

type Side = "latin" | "cjk" | null;

function kind(ch: string): Side {
  if (!ch) return null;
  if (CJK.test(ch)) return "cjk";
  return WORD.test(ch) ? "latin" : null;
}

/** 下标 `at` 之前一个完整字符（跨代理对）。 */
function before(text: string, at: number): string {
  if (at <= 0) return "";
  const low = text.charCodeAt(at - 1);
  return at >= 2 && low >= 0xdc00 && low <= 0xdfff ? text.slice(at - 2, at) : text.slice(at - 1, at);
}

function after(text: string, at: number): string {
  const cp = text.codePointAt(at);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

/** 朝一个方向跳过标点（不跨空白），返回遇到的第一个文字的类别。 */
function nearest(text: string, at: number, step: -1 | 1): Side {
  for (let i = at; step < 0 ? i > 0 : i < text.length;) {
    const ch = step < 0 ? before(text, i) : after(text, i);
    if (SPACE.test(ch)) return null;
    const side = kind(ch);
    if (side) return side;
    i += step * ch.length;
  }
  return null;
}

/**
 * 单个标点的语境：紧挨着中日韩文字或全角标点的按中文；否则看两侧（跳过标点、不跨空白）最近的文字，
 * 有西文字母或数字就按西文；两侧都是空白时，整段没有中日韩文字才按西文。
 */
function contextOf(text: string, i: number, wholeLatin: () => boolean): Side {
  if (kind(before(text, i)) === "cjk" || kind(after(text, i + 1)) === "cjk") return "cjk";
  const left = nearest(text, i, -1);
  const right = nearest(text, i + 1, 1);
  if (left === "cjk" || right === "cjk") return "cjk";
  if (left === "latin" || right === "latin") return "latin";
  return wholeLatin() ? "latin" : "cjk";
}

/**
 * 返回应按西文比例宽度显示的标点下标（UTF-16），升序。
 * 成对的引号取同一种宽度：任一侧按中文，两个都按中文（`他说“Hello”` 两个引号都是全角）。
 * 两侧都是字母的 `’` 是撇号，不参与配对。
 */
export function latinPunctuation(text: string): number[] {
  if (!AMBIGUOUS.test(text)) return [];
  let whole: boolean | undefined;
  const wholeLatin = () => (whole ??= !CJK.test(text));
  const side = new Map<number, Side>();
  const partner = new Map<number, number>();
  const open: Record<"double" | "single", number[]> = { double: [], single: [] };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!AMBIGUOUS.test(ch)) continue;
    side.set(i, contextOf(text, i, wholeLatin));
    if (ch === "\u201C") open.double.push(i);
    else if (ch === "\u2018") open.single.push(i);
    else if (ch === "\u201D" || ch === "\u2019") {
      const apostrophe = ch === "\u2019" && WORD.test(before(text, i)) && WORD.test(after(text, i + 1));
      const stack = ch === "\u201D" ? open.double : open.single;
      const start = apostrophe ? undefined : stack.pop();
      if (start !== undefined) {
        partner.set(i, start);
        partner.set(start, i);
      }
    }
  }
  const marks: number[] = [];
  for (const [i, value] of side) {
    const other = partner.get(i);
    if (value === "latin" && (other === undefined || side.get(other) === "latin")) marks.push(i);
  }
  return marks;
}
