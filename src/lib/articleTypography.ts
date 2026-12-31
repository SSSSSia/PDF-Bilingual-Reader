import type { Element, ElementContent, Root } from "hast";

/** 只按带编号和分隔符的图表题注排版，正文中提及图号仍用正文字号。 */
export function isCaption(text: string) {
  return /^\s*(?:\*{1,2})?(?:fig(?:ure)?\.?|table|图|表)\s*(?:[a-z]?\d+[a-z]?|[ivxlcdm]+)\s*[:：.。]\s*(?!\d)/i.test(text);
}

// 切分显示用的文本节点，原字符串与高亮使用的字符偏移保持一致。
const citation = /\[\d+(?:\s*[,，–—-]\s*\d+)*\]|(?:\b(?:fig(?:ure)?\.?|table)\s+|[图表]\s*)(\d+[a-z]?)|(?:[,，(（]\s*)((?:19|20)\d\d[a-z]?)(?=[)）,，;；])/gi;

function markReferences(value: string): ElementContent[] {
  const parts: ElementContent[] = [];
  let cursor = 0;
  for (const match of value.matchAll(citation)) {
    const label = match[1] ?? match[2] ?? match[0];
    const end = match.index! + match[0].length;
    const start = end - label.length;
    if (start > cursor) parts.push({ type: "text", value: value.slice(cursor, start) });
    parts.push({ type: "element", tagName: "span", properties: { className: ["article-reference"] },
      children: [{type: "text", value: label}] });
    cursor = end;
  }
  if (cursor < value.length) parts.push({type: "text", value: value.slice(cursor)});
  return parts;
}

export function articleReferences() {
  function visit(node: Element) {
    if (!["p", "span", "em", "strong", "li", "ol", "ul", "blockquote"].includes(node.tagName)) return;
    node.children = node.children.flatMap(child => {
      if (child.type === "element") visit(child);
      if (child.type === "text" && /\d/.test(child.value)) return markReferences(child.value);
      return [child];
    });
  }
  return (root: Root) => {
    for (const child of root.children) if (child.type === "element") visit(child);
  };
}
