import type { ReactNode } from "react";
import { latinPunctuation } from "../lib/punctuation";

/**
 * 把西文语境里的弯引号、撇号与省略号包进 `.latin-punct`，样式让中文字体改用比例宽度字形。
 * 文字本身不变，复制、划词与引用不受影响。`marks` 是 `latinPunctuation` 对整段文字的结果，
 * `offset` 是 `text` 在整段里的起点：同一段被拆成多个节点（加粗、链接）时，标点两侧的字仍按整段判断。
 */
export function punctuate(text: string, marks: readonly number[] = latinPunctuation(text), offset = 0): ReactNode {
  const end = offset + text.length;
  const own = marks.filter((at) => at >= offset && at < end);
  if (!own.length) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  for (let k = 0; k < own.length;) {
    const start = own[k] - offset;
    let stop = start + 1;
    // 相邻的几个合成一段，少建节点。
    while (k + 1 < own.length && own[k + 1] - offset === stop) { k += 1; stop += 1; }
    k += 1;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(<span key={start} className="latin-punct">{text.slice(start, stop)}</span>);
    last = stop;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
