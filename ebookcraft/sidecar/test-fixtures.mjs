// Synthetic EPUB / DOCX fixtures shared by sidecar contract and E2E tests.
// They exercise chapter extraction, inline formatting, lists, tables, images
// and cover skipping without shipping binary test assets in the repository.

export const TEST_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export const EPUB_FIXTURE = {
  title: "测试 EPUB",
  author: "原作者",
  language: "zh-Hans",
  chapters: ["第一章 起风", "第二章 归途"],
};

export async function buildEpubFixture(JSZip, { image = TEST_PNG } = {}) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:test:epub-fixture</dc:identifier>
    <dc:title>${EPUB_FIXTURE.title}</dc:title>
    <dc:creator>${EPUB_FIXTURE.author}</dc:creator>
    <dc:language>${EPUB_FIXTURE.language}</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="fig" href="images/fig.png" media-type="image/png"/>
    <item id="coverimg" href="images/cover.png" media-type="image/png" properties="cover-image"/>
  </manifest>
  <spine>
    <itemref idref="cover"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
  );
  zip.file(
    "OEBPS/nav.xhtml",
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head><body>
  <nav epub:type="toc"><ol>
    <li><a href="text/ch1.xhtml">第一章 起风</a></li>
    <li><a href="text/ch2.xhtml">第二章 归途</a></li>
  </ol></nav>
</body></html>`,
  );
  zip.file(
    "OEBPS/cover.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head><body><img src="images/cover.png" alt="cover"/></body></html>`,
  );
  zip.file(
    "OEBPS/text/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body>
  <h1>第一章 起风</h1>
  <p>这是 <strong>粗体</strong> 和 <em>斜体</em>，还有 <a href="https://example.com">链接</a>。</p>
  <ul><li>项目一</li><li>项目二</li></ul>
  <p>看图：</p>
  <img src="../images/fig.png" alt="示意图"/>
  <table><tr><th>列一</th><th>列二</th></tr><tr><td>甲</td><td>乙</td></tr></table>
</body></html>`,
  );
  zip.file(
    "OEBPS/text/ch2.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第二章</title></head><body>
  <p>没有标题的章节正文。</p>
  <blockquote>引用一句。</blockquote>
  <pre><code>const x = 1;</code></pre>
</body></html>`,
  );
  zip.file("OEBPS/images/fig.png", image);
  zip.file("OEBPS/images/cover.png", image);
  return zip.generateAsync({ type: "nodebuffer" });
}

export async function buildDocxFixture(JSZip, { image = TEST_PNG } = {}) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>`,
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 潮汐</w:t></w:r></w:p>
  <w:p>
    <w:r><w:t xml:space="preserve">这是 </w:t></w:r>
    <w:r><w:rPr><w:b/></w:rPr><w:t>粗体</w:t></w:r>
    <w:r><w:t> 和 </w:t></w:r>
    <w:r><w:rPr><w:i/></w:rPr><w:t>斜体</w:t></w:r>
    <w:r><w:t>。</w:t></w:r>
  </w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第一项</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>第二项</w:t></w:r></w:p>
  <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>子项目</w:t></w:r></w:p>
  <w:tbl>
    <w:tr><w:tc><w:p><w:r><w:t>列一</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列二</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr>
  </w:tbl>
  <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>第一节 清晨</w:t></w:r></w:p>
  <w:p>
    <w:r><w:t>插图：</w:t></w:r>
    <w:r><w:drawing><wp:inline><wp:docPr id="1" name="图片 1" descr="示意图"/><a:graphic><a:graphicData><a:blip r:embed="rId5"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>
  </w:p>
  <w:sectPr/>
</w:body>
</w:document>`,
  );
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`,
  );
  zip.file(
    "word/numbering.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`,
  );
  zip.file("word/media/image1.png", image);
  zip.file(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>测试 DOCX</dc:title>
  <dc:creator>文档作者</dc:creator>
</cp:coreProperties>`,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
