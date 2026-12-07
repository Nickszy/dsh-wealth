// 合成夹具构造器：只为测试生成明显虚构的样本（金额/账号全是示例值）。
// 字段布局依据见 HISTORY-DESIGN.md「对账单导入」：
// - 富途年度账单 xlsx / 月結單 PDF：BH-M87/futu-statement-skill（MIT）记载的工作表与段落结构。
// - 长桥对账单：BH-M87/longbridge-statement-skill（MIT）记载的官方结单 JSON 段落与字段名。
// 只借方法，不复制代码；不提交任何真实账单。
import { deflateSync, deflateRawSync } from 'node:zlib'

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)) }
  return (crc ^ 0xffffffff) >>> 0
}
const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const col = (index) => { let out = ''; for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + (n - 1) % 26) + out; return out }

function zipEntries(entries) {
  const parts = [], central = []; let offset = 0
  for (const [name, value] of Object.entries(entries)) {
    const raw = Buffer.from(value), data = deflateRawSync(raw), path = Buffer.from(name)
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(raw), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(path.length, 26)
    const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(8, 10)
    dir.writeUInt32LE(crc32(raw), 16); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(path.length, 28); dir.writeUInt32LE(offset, 42)
    parts.push(local, path, data); central.push(dir, path); offset += local.length + path.length + data.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

/** 合成 XLSX 工作簿（base64）：sheets = [[工作表名, [[单元格,...],...]], ...]。 */
export function workbook(sheets) {
  const entries = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="0"/><sheets>${sheets.map(([name], i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  }
  for (let i = 0; i < sheets.length; i++) {
    entries[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheets[i][1].map((cells, r) => `<row r="${r + 1}">${cells.map((cell, c) => {
      if (cell == null) return ''
      const ref = `${col(c)}${r + 1}`
      return typeof cell === 'number' ? `<c r="${ref}"><v>${cell}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${xml(cell)}</t></is></c>`
    }).join('')}</row>`).join('')}</sheetData></worksheet>`
  }
  return zipEntries(entries).toString('base64')
}

/**
 * 合成带文本层的 PDF（base64）：lines 按行绘制，用 Type0/Identity-H + ToUnicode CMap
 * 把 CID 直接映射回 Unicode。渲染需要字形数据，文本抽取只需要这张映射表。
 */
export function textLayerPdf(lines) {
  let content = 'BT /F1 9 Tf 10 790 Td 10 TL\n'
  for (const line of lines) {
    const hex = [...line].map((ch) => ch.codePointAt(0).toString(16).padStart(4, '0')).join('')
    content += `<${hex}> Tj T*\n`
  }
  content += 'ET'
  const toUnicode = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
1 beginbfrange
<0000> <FFFF> <0000>
endbfrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end`
  const objects = []
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'
  objects[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'
  objects[4] = '<< /Type /Font /Subtype /Type0 /BaseFont /Fixture-Identity-H /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>'
  objects[5] = { stream: deflateSync(Buffer.from(content, 'latin1')) }
  objects[6] = '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fixture /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 /CIDToGIDMap /Identity >>'
  objects[7] = { stream: deflateSync(Buffer.from(toUnicode, 'latin1')) }
  let out = Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')
  const offsets = []
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = out.length
    const obj = objects[i]
    if (obj && obj.stream) out = Buffer.concat([out, Buffer.from(`${i} 0 obj\n<< /Length ${obj.stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), obj.stream, Buffer.from('\nendstream\nendobj\n', 'latin1')])
    else out = Buffer.concat([out, Buffer.from(`${i} 0 obj\n${obj}\nendobj\n`, 'latin1')])
  }
  const xref = out.length
  let table = `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let i = 1; i < objects.length; i++) table += String(offsets[i]).padStart(10, '0') + ' 00000 n \n'
  table += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.concat([out, Buffer.from(table, 'latin1')])
}

/** 长桥对账单 CSV（段落布局）：sections = [{name, header, rows}]。 */
export function longbridgeSectionCsv(sections) {
  const lines = []
  for (const section of sections) {
    lines.push(section.name)
    lines.push(section.header.join(','))
    for (const row of section.rows) lines.push(row.map((cell) => (cell == null ? '' : String(cell))).join(','))
  }
  return lines.join('\n')
}

/** 富途年度账单样例工作表（全部为示例值）。 */
export function futuAnnualSheets({ withOverview = true } = {}) {
  const sheets = [
    ['证券-交易流水', [
      ['品类', '成交时间', '交收日期', '代码名称', '方向', '币种', '数量/面值', '价格', '成交金额', '总费用', '变动金额'],
      ['证券', '2025/01/27 09:30:00', '2025/01/29', '00700 腾讯控股', '买入开仓', 'HKD', 100, 3.5, 350, 1, -351],
      ['证券', '2025/02/06 16:00:00', '2025/02/10', 'AAPL 苹果公司', '卖出平仓', 'USD', 10, 190.5, 1905, 1.05, 1903.95],
      ['证券', '2025/03/12 10:00:00', '2025/03/14', '00700 腾讯控股', '*卖出平仓', 'HKD', 50, 4.1, 205, 1, 204],
      ['期权', '2025/03/13 21:30:00', '2025/03/14', 'XOP251217C00450000 示例期权', '卖出开仓', 'USD', 1, 120, 120, 1.3, 118.7],
      ['基金', '2025/03/16 10:00:00', '-', '880001 货币基金', '买入', 'HKD', 1000, 1, 1000, 0, -1000],
    ]],
    ['证券-资金进出', [
      ['日期', '类型', '币种', '变动金额', '备注'],
      ['20250102', '出入金', 'HKD', 10000, '转数快入金'],
      ['20250127', '出入金', 'HKD', -351, '买入交收'],
      ['20250131', '公司行动', 'HKD', 20.5, 'F/D-HKD0.41/SH SEHK 00700，100 股'],
      ['20250228', '月度利息扣除', 'HKD', -3.3, '融资月息'],
      ['20250301', '首次税局登记费', 'HKD', -100, '税务编号登记'],
      ['20250316', '基金申购', 'HKD', 1000, '货币基金申购'],
      ['20250320', '神秘业务', 'HKD', 7.7, '未知类型示例'],
    ]],
    ['证券-资产进出', [
      ['日期', '代码名称', '数量', '备注'],
      ['20250401', '00386 中国石油股份', 500, '股份转入（转仓）'],
      ['20250402', '00386 中国石油股份', 100, 'EXP-XYZ-20250402 到期示例'],
    ]],
    ['证券-持仓总览', [
      ['代码名称', '数量/面值', '市值', '币种', '时期类型'],
      ['00700 腾讯控股', 50, 205, 'HKD', '期初'],
      ['00700 腾讯控股', 50, 207, 'HKD', '期末'],
    ]],
  ]
  if (withOverview) sheets.push(['证券-资金总览', [['时期类型', '币种', '金额'], ['期初', 'HKD', 9649], ['期末', 'HKD', 9699.2]]])
  return sheets
}
