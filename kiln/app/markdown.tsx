import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { SearchSource } from "../lib/kiln/contracts";

type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

function linkCitations(sources: SearchSource[]) {
  const byId = new Map(sources.map(source => [source.id, source]));
  function walk(node: Node) {
    if (!node.children || node.tagName === "a" || node.tagName === "code" || node.tagName === "pre") return;
    node.children = node.children.flatMap(child => {
      if (child.type !== "text" || !child.value) {
        walk(child);
        return child;
      }
      return child.value.split(/(\[\d+\])/g).filter(Boolean).map(value => {
        const source = /^\[\d+\]$/.test(value) ? byId.get(Number(value.slice(1, -1))) : undefined;
        const label: Node = { type: "text", value };
        return source ? {
          type: "element", tagName: "a", children: [label],
          properties: { href: source.url, className: ["source-reference"], ariaLabel: `来源 ${source.id}：${source.title}` },
        } : label;
      });
    });
  }
  return (tree: Node) => { if (byId.size) walk(tree); };
}

export function Markdown({ content, sources = [] }: { content: string; sources?: SearchSource[] }) {
  return <div className="markdown">
    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[[linkCitations, sources]]} skipHtml
      disallowedElements={["img"]}
      components={{
        a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
        table: ({ node: _node, ...props }) => <div className="markdown-table" role="region" aria-label="表格" tabIndex={0}><table {...props} /></div>,
      }}>{content}</ReactMarkdown>
  </div>;
}
