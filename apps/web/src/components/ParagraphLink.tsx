export function ParagraphLink({ id }: { id?: string }) {
  return id ? <a href={`#${encodeURIComponent(id)}`} className="paragraph-link" tabIndex={0} aria-label="复制段落链接" title="复制段落链接" /> : null;
}
