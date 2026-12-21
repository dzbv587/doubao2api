/**
 * 读取 Chromium Cookies 库（SQLite）。
 *
 * 插件安装时不跑构建脚本，原生模块装不了，所以这里用一个最小只读解析器
 * 直接读 B-tree 叶子页——读一张 Cookies 表不需要完整引擎。
 *
 * 两个容易踩的偏移：
 *  - 第 1 页开头有 100 字节的数据库头，btree 头在 100 之后；但 cell 指针的
 *    值是相对「页起点」的，不是相对 btree 头。
 *  - 记录头里的 varint 序列给出各列类型，整数按类型宽度自解码，文本按长度切。
 */
import { readFile } from 'node:fs/promises'

const HEADER_SIZE = 100
const LEAF_TABLE = 0x0d
const INT_SIZE = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 6, 6: 8 }

/** 读出一张表的所有行，行是按 SQLite 声明顺序排列的列值数组 */
/**
 * 把 -wal 文件里较新的页合并进主库。
 *
 * Chromium 开着的时候，新写入的 Cookie 往往还在 WAL 里，没 checkpoint 到主库。
 * 只读主库会漏掉最近的登录（典型场景：用户刚在客户端登录完就去读，读到的是旧账号）。
 *
 * WAL 的格式：
 *   文件头 32 字节（magic 0x377f0682 / 0x377f0683、页大小、checkpoint 序号）
 *   之后是一串帧，每帧 24 字节头 + 一页数据：
 *     0-3   页号
 *     4-7   该页提交后的数据库大小（0 表示不是提交帧）
 *     8-11  盐值 1
 *     12-15 盐值 2
 *     16-19 校验和 1
 *     20-23 校验和 2
 *
 * 这里只做「按页号覆盖」：同一页号出现多次时后面的覆盖前面的。
 * 不做校验和验证——读的是自己机器上的客户端文件，不是不可信输入，
 * 而且校验算法跟页大小有关，实现容易出错。实在读到坏页，下面的解析会报错。
 *
 * @param {Buffer} db 主库内容
 * @param {Buffer} wal WAL 内容
 * @returns {Buffer} 合并后的库
 */
function applyWal(db, wal) {
  if (wal.length < 32) return db
  const magic = wal.readUInt32BE(0)
  // 0x377f0682 = 大端校验和，0x377f0683 = 小端；页大小都是大端读的
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return db
  const pageSize = wal.readUInt32BE(8)
  if (!pageSize || pageSize < 512 || pageSize > 65536) return db
  const frameSize = 24 + pageSize
  const frameCount = Math.floor((wal.length - 32) / frameSize)
  if (frameCount <= 0) return db

  // 展开成一页一页，后面的覆盖前面的
  const pages = new Map()
  for (let i = 0; i < frameCount; i++) {
    const at = 32 + i * frameSize
    const pageNo = wal.readUInt32BE(at)
    if (!pageNo) continue
    pages.set(pageNo, wal.subarray(at + 24, at + 24 + pageSize))
  }
  if (!pages.size) return db

  // 合并：主库的页被 WAL 里同号页替换，WAL 里更大的页号追加到末尾
  const maxPage = Math.max(...pages.keys())
  const totalPages = Math.max(Math.ceil(db.length / pageSize), maxPage)
  const out = Buffer.alloc(totalPages * pageSize)
  db.copy(out, 0, 0, Math.min(db.length, out.length))
  for (const [pageNo, data] of pages) {
    if (pageNo > totalPages) continue
    data.copy(out, (pageNo - 1) * pageSize)
  }
  return out
}

/**
 * 读一个 SQLite 库（会自动合并旁边的 -wal）。
 *
 * @param {string} file 主库路径
 * @param {string} [walFile] WAL 路径，省缺时按 `<file>-wal` 找
 */
export async function readDatabase(file, walFile) {
  let db = await readFile(file)
  const walPath = walFile ?? `${file}-wal`
  try {
    const wal = await readFile(walPath)
    db = applyWal(db, wal)
  } catch { /* 没有 WAL 就是最正常的情况 */ }
  return db
}

export async function readCookies(file, walFile) {
  const db = await readDatabase(file, walFile)
  // 空文件或过短的文件会让下面的 readUInt16BE 抛 RangeError（越界），
  // 用户看到「Attempt to access memory outside buffer bounds」根本无从判断。
  // 这里提前给出可读的错误：文件不像一个 SQLite 库。
  if (db.length < 100) {
    throw new Error(`Cookie 文件不完整（只有 ${db.length} 字节），可能客户端还没写完或文件已损坏。`)
  }
  const pageSize = db.readUInt16BE(16) || 65536

  // 先在 sqlite_master（第 1 页的叶子）里找 Cookies 表的根页与建表语句
  let rootPage = 0
  let createSql = ''
  for (const cell of leafCells(db, pageSize, 1)) {
    const row = parseRecord(db, cell)
    if (!Array.isArray(row) || row.length < 5) continue
    // 表名不区分大小写：不同 Chromium 版本有 Cookies / cookies 两种写法
    if (String(row[0]).toLowerCase() === 'table' && String(row[1]).toLowerCase() === 'cookies') {
      rootPage = Number(row[3])
      createSql = String(row[4] ?? '')
      break
    }
  }
  if (!rootPage) throw new Error('Cookies 库里找不到 Cookies 表。')

  // 列的顺序随 Chromium 版本变过（新版首列是 creation_utc），必须从建表语句读
  const columns = parseColumns(createSql)
  if (!columns.includes('host_key')) throw new Error(`Cookies 表结构异常：${createSql.slice(0, 200)}`)

  const rows = []
  const queue = [rootPage]
  const seen = new Set()
  while (queue.length) {
    const page = queue.shift()
    if (seen.has(page)) continue
    seen.add(page)
    const pageStart = (page - 1) * pageSize
    if (pageStart >= db.length) continue
    const type = db[pageStart]
    if (type === 0x05) {
      // 内部页：cell 指针槽里存的是**页内偏移**，不是子页号。
      // 要先加上页起点读 4 字节，才是真正的子页号。
      // 而且最右子页单独放在 headerAt + 8（4 字节），不在指针数组里。
      //
      // 之前这里把 UInt16 的偏移当成子页号 push 进去，读到的都是垃圾页号，
      // pageStart >= db.length 全被跳过，导致 0 行——上层就报「该配置没有豆包登录会话」。
      const headerAt = pageStart + (page === 1 ? HEADER_SIZE : 0)
      const count = db.readUInt16BE(headerAt + 3)
      for (let i = 0; i < count; i++) {
        const slotAt = headerAt + 12 + i * 2
        if (slotAt + 2 > db.length) break
        const childAt = pageStart + db.readUInt16BE(slotAt)
        if (childAt + 4 > db.length) continue
        queue.push(db.readUInt32BE(childAt))
      }
      if (headerAt + 12 <= db.length) {
        const rightAt = db.readUInt32BE(headerAt + 8)
        if (rightAt > 0) queue.push(rightAt)
      }
      continue
    }
    for (const cell of leafCells(db, pageSize, page)) {
      const values = parseRecord(db, cell)
      if (!Array.isArray(values)) continue
      const record = {}
      columns.forEach((name, index) => { record[name] = values[index] })
      if (!record.host_key) continue
      rows.push({
        host: String(record.host_key),
        name: String(record.name ?? ''),
        value: record.value ?? '',
        encrypted: Buffer.isBuffer(record.encrypted_value) ? record.encrypted_value : Buffer.alloc(0),
        path: String(record.path ?? '/'),
        expires: Number(record.expires_utc) || 0,
        secure: Number(record.is_secure) === 1,
        httpOnly: Number(record.is_httponly) === 1,
      })
    }
  }
  return { pageSize, rows, columns }
}

/** 从 CREATE TABLE 语句里按出现顺序取列名 */
export function parseColumns(sql) {
  const open = sql.indexOf('(')
  const close = sql.lastIndexOf(')')
  if (open < 0 || close < open) return []
  const body = sql.slice(open + 1, close)
  const names = []
  let depth = 0
  let current = ''
  const parts = []
  for (const char of body) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) { parts.push(current); current = ''; continue }
    current += char
  }
  parts.push(current)
  for (const part of parts) {
    const trimmed = part.trim()
    // 跳过表级约束
    if (/^(primary|unique|check|foreign|constraint)\b/i.test(trimmed)) continue
    // 列名可能用 "x" / [x] / `x` 包裹
    const match = trimmed.match(/^(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))/)
    if (match) names.push((match[1] || match[2] || match[3] || match[4]).toLowerCase())
  }
  return names
}

function* leafCells(db, pageSize, page) {
  const pageStart = (page - 1) * pageSize
  const headerAt = pageStart + (page === 1 ? HEADER_SIZE : 0)
  if (db[headerAt] !== LEAF_TABLE) return
  const count = db.readUInt16BE(headerAt + 3)
  const pageEnd = Math.min(pageStart + pageSize, db.length)
  for (let i = 0; i < count; i++) {
    const pointerAt = headerAt + 8 + i * 2
    if (pointerAt + 2 > db.length) break
    const at = pageStart + db.readUInt16BE(pointerAt)
    if (at + 2 > db.length) break
    const length = readVarint(db, at)
    const rowid = readVarint(db, at + length.length)
    const body = at + length.length + rowid.length
    const local = pageEnd - body
    let payload
    if (length.value <= local) {
      payload = db.subarray(body, body + length.value)
    } else {
      // 溢出页：本页留一段，剩下的在溢出链里
      const parts = [db.subarray(body, body + local)]
      let next = db.readUInt32BE(body + local - 4)
      let guard = 0
      while (next && guard++ < 64) {
        const overflowAt = (next - 1) * pageSize
        if (overflowAt + pageSize > db.length) break
        parts.push(db.subarray(overflowAt + 4, overflowAt + pageSize))
        next = db.readUInt32BE(overflowAt)
      }
      payload = Buffer.concat(parts).subarray(0, length.value)
    }
    yield payload
  }
}

function readVarint(db, at) {
  let value = 0
  for (let i = 0; i < 9; i++) {
    const byte = db[at + i]
    if (byte === undefined) throw new Error('SQLite varint 越界。')
    if (i === 8) return { value: value * 256 + byte, length: 9 }
    value = value * 128 + (byte & 0x7f)
    if ((byte & 0x80) === 0) return { value, length: i + 1 }
  }
  throw new Error('SQLite varint 格式异常。')
}

function parseRecord(db, payload) {
  if (!payload?.length) return null
  const headerSize = readVarint(payload, 0)
  const types = []
  let at = headerSize.length
  while (at < headerSize.value) {
    const type = readVarint(payload, at)
    types.push(type.value)
    at += type.length
  }
  const values = []
  let cursor = headerSize.value
  for (const type of types) {
    if (type === 0) { values.push(null); continue }
    if (type >= 1 && type <= 6) { values.push(readInteger(payload, cursor, type)); cursor += INT_SIZE[type]; continue }
    if (type === 7) { values.push(payload.readDoubleBE(cursor)); cursor += 8; continue }
    if (type === 8) { values.push(0); continue }
    if (type === 9) { values.push(1); continue }
    if (type < 12) throw new Error(`SQLite 列类型 ${type} 不受支持。`)
    const length = (type - 12) >> 1
    const bytes = payload.subarray(cursor, cursor + length)
    cursor += length
    values.push(type % 2 === 0 ? bytes : bytes.toString('utf8'))
  }
  return values
}

function readInteger(buffer, at, type) {
  switch (type) {
    case 1: return buffer.readInt8(at)
    case 2: return buffer.readInt16BE(at)
    case 3: return (buffer.readUInt8(at) << 16) | buffer.readUInt16BE(at + 1)
    case 4: return buffer.readInt32BE(at)
    case 5: return buffer.readUIntBE(at, 6)
    default: return Number(buffer.readBigInt64BE(at))
  }
}

/** 测试钩子。 */
export const _internal = { applyWal }
