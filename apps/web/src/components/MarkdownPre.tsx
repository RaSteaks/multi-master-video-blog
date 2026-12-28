import { Children, isValidElement, type ComponentPropsWithoutRef, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { parseGaussianSplatConfig } from "@/lib/gaussian-splat";
import { GaussianSplatEmbed } from "./GaussianSplatEmbed";
import { ParagraphLink } from "./ParagraphLink";
import { CodeBlock } from "./CodeBlock";

export function MarkdownPre({
  children,
  node,
  ...props
}: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const childNodes = Children.toArray(children);
  const codeNode = childNodes.length === 1 ? childNodes[0] : null;

  if (
    isValidElement<{ className?: string; children?: ReactNode }>(codeNode) &&
    codeNode.props.className?.split(/\s+/).includes("language-3dgs")
  ) {
    const result = parseGaussianSplatConfig(
      textFromChildren(codeNode.props.children).trim(),
    );

    const scene = !result.ok ? (
      <div className="gaussian-splat-config-error" role="note">
        <strong>这个 3DGS 交互场景无法显示。</strong>
        <small>配置有误：{result.error}</small>
      </div>
    ) : <GaussianSplatEmbed config={result.config} />;
    if (!props.id) return scene;
    return <div data-width="wide" id={props.id} lang={props.lang} tabIndex={props.tabIndex} data-fingerprint={node?.properties.dataFingerprint} data-copy-block>
      {scene}<ParagraphLink id={props.id} />
    </div>;
  }

  const language = isValidElement<{ className?: string }>(codeNode)
    ? codeNode.props.className?.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1]
    : undefined;
  return <CodeBlock language={language} {...props}>{children}</CodeBlock>;
}

function textFromChildren(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(textFromChildren).join("");
  }

  if (
    children &&
    typeof children === "object" &&
    "props" in children &&
    typeof children.props === "object" &&
    children.props &&
    "children" in children.props
  ) {
    return textFromChildren(children.props.children as ReactNode);
  }

  return "";
}
