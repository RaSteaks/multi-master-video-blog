import { describe, expect, it } from "vitest";
import { readMarkdown } from "./markdown-import";
import { editArticleImage } from "./markdown-image-references";
import { hasMisplacedImageTarget, parseMarkdownImages, replaceArticleImageUrls } from "../../../../shared/markdown-images.mjs";

function file(path: string, content = "", type = "") {
  const file = new File([content], path.split("/").pop()!, { type });
  if (path.includes("/")) Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}

describe("illustrated Markdown import", () => {
  it("matches relative to the document, decodes URL paths and reuses each selected image", async () => {
    const source = file("book/notes/post.md", [
      "![图一](../a/%E6%B5%B7%20A.png?v=2#top)",
      '![图二][other]', '![重复](<../a/海 A.png>)',
      '[other]: <../b/海 A.png> "另一张"',
    ].join("\n\n"));
    const a = file("book/a/海 A.png", "AAA", "image/png");
    const b = file("book/b/海 A.png", "BBB");
    const result = await readMarkdown([source, b, a, file("book/unused.jpg")]);
    expect(result.missing).toEqual([]);
    expect(result.images.map(image => image.file.type)).toEqual(["image/png", "image/png"]);
    expect(result.images[0].file).toBe(a);
    expect(await result.images[1].file.text()).toBe("BBB");
    expect(result.content.split(result.images[0].key)).toHaveLength(3);
    expect(result.content).toContain(`![图二](article-image://${result.images[1].key} "另一张")`);
  });

  it("only changes rendered local images, leaving links, code, math and site/remote URLs intact", async () => {
    const literal = ['`![demo](cover.png)`', '```md\n![demo](cover.png)\n```',
      '$![demo](cover.png)$', '[link](cover.png)', '![remote](https://example.org/a.png)',
      '![site](/api/assets/abc)', '![cdn](//example.org/a.png)', '![abs](file:///tmp/a.png)'].join("\n\n");
    const result = await readMarkdown([file("post.md", literal + "\n\n![yes](./cover.png)"), file("cover.png")]);
    expect(result.images).toHaveLength(1);
    expect(result.content.startsWith(literal)).toBe(true);
    expect(result.missing).toEqual([]);
  });

  it("imports the original behind a clickable thumbnail through its shared definition", async () => {
    const source = '[original]: <coast.png> "Full size"\n\n[![coast][original]][original]';
    const result = await readMarkdown([file("post.md", source), file("coast.png")]);
    expect(result.images).toHaveLength(1);
    expect(result.content).toBe(source.replace("coast.png", "article-image://" + result.images[0].key));
  });

  it("imports HTML img sources, preserves attributes and reports missing files", async () => {
    const source = '> <figure>\n> <IMG alt="岸边" width="180" src = "./a&amp;b.png">\n> </figure>\n\n' +
      '`<img src="example.png">`\n\n<!-- <img src="comment.png"> -->\n\n![同图](./a&b.png)';
    const document = file("post.md", source);
    expect((await readMarkdown([document])).missing).toEqual(["./a&b.png"]);
    const result = await readMarkdown([document, file("a&b.png")]);
    expect(result.images).toHaveLength(1);
    const key = result.images[0].key;
    const placeholder = "article-image://" + key;
    expect(result.content).toBe(source.replace("./a&amp;b.png", placeholder).replace("./a&b.png", placeholder));
    const wire = result.content.replaceAll("\n", "\r\n");
    const index = parseMarkdownImages(wire);
    expect(hasMisplacedImageTarget(wire, index)).toBe(false);
    expect(index.targets.map(range => wire.slice(range.start, range.end))).toEqual([placeholder, placeholder]);
    expect(replaceArticleImageUrls(wire, index.targets, new Map([[key, "/api/assets/saved"]])))
      .toBe(wire.replaceAll(placeholder, "/api/assets/saved"));
    const onlyHtml = file("post.md", '<img src="./a&amp;b.png">');
    expect((await readMarkdown([onlyHtml])).missing).toEqual(["./a&b.png"]);
    const unquoted = await readMarkdown([file("post.md", "Photo <img src=cover.png>"), file("cover.png")]);
    expect(unquoted.content).toBe(`Photo <img src="article-image://${unquoted.images[0].key}">`);
    expect(parseMarkdownImages(unquoted.content).byKey.size).toBe(1);
  });

  it("excludes images inside discarded HTML, even across Markdown nodes", async () => {
    const hidden = [
      '<button><img src="button.png"></button>',
      'Before <button>![hidden](hidden.png)</button> after.',
      '<form>',
      '<figure><img src="form.png"></figure>',
      '![omitted][original]',
      '</form>',
      '[original]: secret.png',
    ].join("\n\n");
    const document = file("post.md", hidden);
    expect(await readMarkdown([document, file("button.png"), file("secret.png")]))
      .toMatchObject({ content: hidden, images: [], missing: [] });

    const source = hidden + '\n\n> <figure>\n> <img src="keep.png" alt="OK">\n> </figure>\n\n![also](keep.png)';
    const result = await readMarkdown([file("post.md", source), file("keep.png")]);
    expect(result.images).toHaveLength(1);
    expect(result.missing).toEqual([]);
    const placeholder = "article-image://" + result.images[0].key;
    expect(result.content).toBe(source.replaceAll("keep.png", placeholder));
    const wire = result.content.replaceAll("\n", "\r\n");
    expect(parseMarkdownImages(wire).targets.map(range => wire.slice(range.start, range.end))).toEqual([placeholder, placeholder]);
  });

  it("ends discarded inline HTML at Markdown container boundaries without losing source offsets", async () => {
    const source = [
      "- A <button>example",
      "- B ![keep](list.png)",
      "",
      "> text <button>![hidden](hidden.png)",
      "",
      'Photo <img alt="visible" src="outside.png">',
      "",
      "<form>", "", "- ![hidden](nested.png)", "", "</form>",
    ].join("\n");
    const document = file("post.md", source);
    expect((await readMarkdown([document])).missing).toEqual(["list.png", "outside.png"]);
    const result = await readMarkdown([document, file("list.png"), file("outside.png"), file("hidden.png"), file("nested.png")]);
    expect(result.images.map(image => image.file.name)).toEqual(["list.png", "outside.png"]);
    const [list, outside] = result.images.map(image => "article-image://" + image.key);
    expect(result.content).toBe(source.replace("list.png", list).replace("outside.png", outside));
    const wire = result.content.replaceAll("\n", "\r\n");
    const index = parseMarkdownImages(wire);
    expect(hasMisplacedImageTarget(wire, index)).toBe(false);
    expect(index.targets.map(target => wire.slice(target.start, target.end))).toEqual([list, outside]);
  });

  it("keeps raw text in quotes and footnotes separate from later images and unused notes", () => {
    const source = [
      "> note <iframe>unclosed",
      "![main](main.png)",
      "[^one]: <form>",
      "![after](after.png) See[^one]",
      "[^unused]: ![pending](pending.png)",
    ].join("\n\n");
    expect(parseMarkdownImages(source).images.map(image => image.url)).toEqual(["main.png", "after.png", "pending.png"]);
  });

  it("keeps source order when the HTML parser moves a misplaced table image", () => {
    const source = '<table><tr><td><img src="cell.png"></td></tr><img src="after.png"></table>';
    expect(parseMarkdownImages(source).images.map(image => image.url)).toEqual(["cell.png", "after.png"]);
  });

  it("reports missing and ambiguous paths without guessing or escaping the selected directory", async () => {
    const content = "![a](../x.png) ![b](sub/x.png) ![c](x.png) ![b](sub/x.png)";
    const result = await readMarkdown([file("post.md", content), file("x.png"), file("x.png")]);
    expect(result.images).toEqual([]);
    expect(result.missing).toEqual(["../x.png", "sub/x.png", "x.png"]);
    expect(result.content).toBe(content);
  });

  it("checks only referenced files and rejects unsupported images and excess attachments", async () => {
    await expect(readMarkdown([file("post.md", "![a](vector.svg)"), file("vector.svg")])).rejects.toThrow("图片");
    const images = Array.from({ length: 25 }, (_, i) => file(`${i}.png`));
    await expect(readMarkdown([file("post.md", images.map(f => `![](${f.name})`).join("\n")), ...images])).rejects.toThrow("24");
    const document = file("post.md", "正文");
    await expect(readMarkdown([file("other.md")], document)).rejects.toThrow("post.md");
    await expect(readMarkdown([file("root/a/post.md"), file("root/b/post.md")], document)).rejects.toThrow("同名");
  });
});

describe("editing local attachment references", () => {
  it("edits quoted and absent HTML alt attributes without changing the source or surrounding text", () => {
    const source = 'Before <img width=80 src="article-image://a" alt=old> and <IMG SRC="article-image://a">.';
    expect(editArticleImage(source, "a", 'A & "B"')).toBe(
      'Before <img width=80 src="article-image://a" alt="A &amp; &quot;B&quot;"> and <IMG alt="A &amp; &quot;B&quot;" SRC="article-image://a">.');
    expect(editArticleImage(source, "a")).toBe("Before  and .");
  });
  it("removes the selected image and its image-only definition without editing examples or other attachments", () => {
    const example = "```md\n![example](article-image://one)\n\n\nend\n```";
    const other = '![other](<article-image://two> "keep")';
    const source = [example, "![a][one] ![b][one]", "[one]: <article-image://one>", other].join("\n\n");
    const refs = parseMarkdownImages(source).byKey;
    expect(refs.get("one")?.map(ref => source.slice(ref.start, ref.end))).toEqual(["![a][one]", "![b][one]"]);
    const result = editArticleImage(source, "one");
    expect(result).toBe([example, " ", "", other].join("\n\n"));
  });

  it("keeps definitions that ordinary links still use", () => {
    const source = "![photo][asset]\n\n[link][asset]\n\n[asset]: article-image://one";
    expect(editArticleImage(source, "one"))
      .toBe("\n\n[link][asset]\n\n[asset]: article-image://one");
  });

  it("renames descriptions without breaking full, collapsed or shortcut references", () => {
    const source = "![asset] ![asset][] ![old][asset] ![](<article-image://one> 'direct')\n\n[asset]: <article-image://one> 'full'";
    expect(editArticleImage(source, "one", "new")).toBe(
      "![new][asset] ![new][asset] ![new][asset] ![new](<article-image://one> 'direct')\n\n[asset]: <article-image://one> 'full'",
    );
  });

  it("replaces shared destinations once and preserves code and math with multipart line endings", () => {
    const literal = ["> ```md", "> ![sample](article-image://one)", "> ```", "", "    ![code](article-image://one)", "",
      "`![inline](article-image://one)` and $![math](article-image://one)$"].join("\r\n");
    const source = literal + '\r\n\r\n[ref]: <article-image://one> "keep"\r\n\r\n[![a][ref]][ref] ![b][ref]';
    const index = parseMarkdownImages(source);
    expect(hasMisplacedImageTarget(source, index)).toBe(false);
    expect(index.targets).toHaveLength(1);
    expect(replaceArticleImageUrls(source, index.targets, new Map([["one", "/api/assets/file"]])))
      .toBe(source.replace("[ref]: <article-image://one>", "[ref]: </api/assets/file>"));
  });

  it("accepts a shared original only at a definition used by an image", () => {
    for (const source of ["[original](article-image://one)", "[original](article-image&#58;//one)",
      "[original][ref]\n\n[ref]: article-image://one", "[original][ref]\n\n[ref]: article-image&#58;//one",
      "![file](article-image://one) and article-image://one"]) {
      expect(hasMisplacedImageTarget(source, parseMarkdownImages(source))).toBe(true);
    }
  });

  it("does not authorize attachments used only inside discarded HTML", () => {
    const source = '<button><img src="article-image://hidden"></button> ![ok](article-image://visible)';
    const index = parseMarkdownImages(source);
    expect([...index.byKey.keys()]).toEqual(["visible"]);
    expect(hasMisplacedImageTarget(source, index)).toBe(true);
  });

  it("keeps newer edits and attachments when applying a completed upload", () => {
    const current = "刚刚添加的文字\n\n[![first][a]][a] ![second](article-image://two)\n\n[a]: <article-image://one>";
    expect(replaceArticleImageUrls(current, parseMarkdownImages(current).targets, new Map([["one", "/api/assets/first"]])))
      .toBe("刚刚添加的文字\n\n[![first][a]][a] ![second](article-image://two)\n\n[a]: </api/assets/first>");
  });
});
