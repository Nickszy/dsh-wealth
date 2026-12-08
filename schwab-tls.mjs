// 嘉信 OAuth 回环回调的自签名证书（零依赖）。
//
// 为什么需要 TLS：官方要求回调地址是 https，唯一例外是 127.0.0.1 这个回环地址；
// 社区标准做法（schwab-py 的 client_from_login_flow）就是在 127.0.0.1 上起一个
// 自签名 https 服务接回调——浏览器会提示证书不受信任，这是预期行为，不影响授权。
//
// 这里不内置任何证书文件（把私钥提交进仓库是安全事故），而是在授权开始时现场生成
// 一把 ECDSA P-256 密钥，并用一个最小的 DER 编码器拼出 X.509 v3 自签名证书：
//   * SAN 里写 IP 127.0.0.1（现代浏览器只认 SAN，CN 已经不够）
//   * basicConstraints CA:FALSE、keyUsage digitalSignature、EKU serverAuth
//   * 有效期 1 天：这张证书只在一个交互授权窗口里活几分钟
// 证书与私钥只留在内存，随监听器一起丢弃，不落盘。
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'

/** DER 长度前缀：短形式单字节，长形式 0x80|n + 大端字节。 */
function derLength(length) {
  if (length < 0x80) return Buffer.from([length])
  const bytes = []
  let value = length
  while (value > 0) { bytes.unshift(value & 0xff); value = Math.floor(value / 256) }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
const sequence = (...parts) => tlv(0x30, Buffer.concat(parts))
const asSet = (...parts) => tlv(0x31, Buffer.concat(parts))
const octetString = content => tlv(0x04, content)
const bitString = (content, unusedBits = 0) => tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), content]))
const utf8String = value => tlv(0x0c, Buffer.from(value, 'utf8'))
const explicit = (tagNumber, content) => tlv(0xa0 | tagNumber, content)

/** 正整数 INTEGER（DER 要求最短补码：最高位为 1 时补一个 0x00）。 */
function positiveInteger(bytes) {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  const body = bytes.subarray(start)
  return tlv(0x02, body[0] & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body)
}

/** 点分 OID → DER（首字节 = 40*arc0 + arc1，其余 base-128）。 */
function objectId(dotted) {
  const arcs = dotted.split('.').map(Number)
  if (arcs.length < 2 || arcs.some(arc => !Number.isInteger(arc) || arc < 0)) throw new TypeError('invalid OID: ' + dotted)
  const out = [40 * arcs[0] + arcs[1]]
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 0x7f]
    let value = Math.floor(arc / 128)
    while (value > 0) { chunk.unshift(0x80 | (value & 0x7f)); value = Math.floor(value / 128) }
    out.push(...chunk)
  }
  return tlv(0x06, Buffer.from(out))
}

/** X.509 的 UTCTime（YYMMDDHHMMSSZ）；年份限定 1950–2049，足够这里的 1 天有效期。 */
function utcTime(date) {
  const pad = value => String(value).padStart(2, '0')
  const year = pad(date.getUTCFullYear() % 100)
  return tlv(0x17, Buffer.from(`${year}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`))
}

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organizationName: '2.5.4.10',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extendedKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1',
}
const ALGORITHM = sequence(objectId(OID.ecdsaWithSha256))
// 这张证书只用于本机回环回调；不对 loopback 之外的任何地址签发。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost'])

function name(commonName) {
  return sequence(asSet(sequence(objectId(OID.commonName), utf8String(commonName))))
}

/** 扩展块：critical 标记只在需要时写（DER 的 DEFAULT FALSE 必须省略）。 */
function extension(oid, { critical = false, value }) {
  return sequence(...[objectId(oid), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octetString(value)])
}

/**
 * 生成一张 127.0.0.1 的自签名证书。
 * @param {{ host?: string, now?: number, validityDays?: number, serial?: Buffer }} [options]
 * @returns {{ key: string, cert: string, expiresAt: string }}
 */
export function createLoopbackCertificate(options = {}) {
  const host = String(options.host || '127.0.0.1')
  // 只签回环地址：0.0.0.0 / 局域网 IP 一律拒绝——这张证书绝不用于对外监听。
  if (!LOOPBACK_HOSTS.has(host)) throw new TypeError('loopback certificate host must be 127.0.0.1 or localhost')
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  const now = Number(options.now ?? Date.now())
  if (!Number.isFinite(now)) throw new TypeError('loopback certificate requires a valid current time')
  const days = Number(options.validityDays ?? 1)
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new TypeError('loopback certificate validityDays must be 1..30')
  const notBefore = new Date(now - 60_000) // 允许一分钟时钟偏差
  const notAfter = new Date(now + days * 86_400_000)

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const serial = options.serial
    ? Buffer.from(options.serial)
    : (() => { const bytes = randomBytes(16); bytes[0] &= 0x7f; bytes[0] |= 0x01; return bytes })()

  // SAN: GeneralName iPAddress [7] 是 4 字节原始地址；DNS 名走 [2] IA5String。
  const generalName = ipv4
    ? tlv(0x87, Buffer.from(ipv4.slice(1).map(Number)))
    : tlv(0x82, Buffer.from(host, 'ascii'))
  const extensions = explicit(3, sequence(
    // TLS 服务器证书：不是 CA，只做数字签名。
    extension(OID.basicConstraints, { critical: true, value: sequence() }),
    extension(OID.keyUsage, { critical: true, value: bitString(Buffer.from([0x80]), 7) }),
    extension(OID.extendedKeyUsage, { value: sequence(objectId(OID.serverAuth)) }),
    extension(OID.subjectAltName, { value: sequence(generalName) }),
  ))

  const subject = name(host)
  const tbsCertificate = sequence(
    explicit(0, positiveInteger(Buffer.from([2]))), // version v3
    positiveInteger(serial),
    ALGORITHM,
    subject, // issuer = subject（自签名）
    sequence(utcTime(notBefore), utcTime(notAfter)),
    subject,
    spki,
    extensions,
  )
  // ECDSA 签名：node:crypto 默认输出 DER 编码的 ECDSA-Sig-Value，直接进 BIT STRING。
  const signature = sign('sha256', tbsCertificate, privateKey)
  const certificate = sequence(tbsCertificate, ALGORITHM, bitString(signature))

  const toPem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END ${label}-----\n`
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: toPem('CERTIFICATE', certificate),
    expiresAt: notAfter.toISOString(),
  }
}
