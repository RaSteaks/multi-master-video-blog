import type { CSSProperties } from "react";

/** Rules a page sets on the site chrome around it. They mount and leave with the page. A body:has()
 * in the global sheet reads the same, but makes Chromium restyle the whole document after every
 * attribute change or insertion anywhere, which drops frames in the home exhibition. */
export function PageChrome({ css }: { css: string }) {
  return <style dangerouslySetInnerHTML={{ __html: css }} />;
}

/** A page's own background photo. It outranks the opaque liquid layer, unless the reader chose liquid. */
export function PageBackground({ url }: { url: string }) {
  return <>
    <PageChrome css='html:not([data-bg-mode="liquid"]) body > .liquid-bg { display: none; }' />
    <div className="site-bg" aria-hidden="true"
      style={{ backgroundImage: `url(${url})`, "--site-bg-blur": "14px" } as CSSProperties} />
  </>;
}
