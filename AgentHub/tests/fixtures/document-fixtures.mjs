import { crc32, deflateRawSync } from "node:zlib";

export function docxFixture() {
  const namespaces = "http://schemas.openxmlformats.org";
  const parts = [
    ["[Content_Types].xml", `<Types xmlns="${namespaces}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`],
    ["_rels/.rels", `<Relationships xmlns="${namespaces}/package/2006/relationships">
      <Relationship Id="rId1" Type="${namespaces}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`],
    ["word/document.xml", `<w:document xmlns:w="${namespaces}/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Документ Word</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Жирный текст</w:t></w:r></w:p>
    </w:body></w:document>`],
  ];
  return zipFixture(parts);
}

export function zipFixture(parts) {
  const payloads = [], entries = [];
  let offset = 0;
  for (const [name, text] of parts) {
    const filename = Buffer.from(name), body = Buffer.from(text);
    const compressed = deflateRawSync(body);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    payloads.push(local, filename, compressed);
    entries.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(entries), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...payloads, directory, end]);
}

export function pdfFixture({ scanned = false } = {}) {
  const contents = scanned ? "q 300 0 0 150 0 0 cm /Im0 Do Q\n"
    : "BT /F1 20 Tf 50 125 Td (PDF document in Hub) Tj ET\n";
  const resources = scanned ? "<< /XObject << /Im0 5 0 R >> >>" : "<< /Font << /F1 5 0 R >> >>";
  const pageResource = scanned
    ? "<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 8 >>\nstream\nFF0000>\nendstream"
    : "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 180] /Resources ${resources} /Contents 4 0 R >>`,
    `<< /Length ${contents.length} >>\nstream\n${contents}endstream`,
    pageResource,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
