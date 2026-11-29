import { titlePhrases } from "@/lib/title-phrases";

/** A display title set phrase by phrase, so lines break after "：" rather than mid-phrase. */
export function TitlePhrases({ title }: { title: string }) {
  return titlePhrases(title).map((phrase, index) => (
    <span className="title-phrase" key={index}>{phrase}</span>
  ));
}
