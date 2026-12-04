// Harness: fake Supabase over Playwright routes. Lives in gitignored screenshots/.
import fs from 'node:fs'
import path from 'node:path'

// §225. Порт можно сменить переменной HARNESS_PORT: на общей машине 5199
// бывает занят сервером соседней ветки, а гасить чужой сервер нельзя.
export const BASE = `http://localhost:${process.env.HARNESS_PORT || 5199}`
export const SB   = 'https://harness.invalid'
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')

export function makeSession(user) {
  const access_token = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({
    sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated',
    exp: 2000000000, iat: 1700000000, session_id: 'sess-' + user.id,
    app_metadata: { provider: 'email' }, user_metadata: user.user_metadata ?? {},
  })}.sig`
  return {
    access_token, refresh_token: 'rt-' + user.id, token_type: 'bearer',
    expires_in: 3600 * 24 * 365, expires_at: 2000000000,
    user: { id: user.id, email: user.email, aud: 'authenticated', role: 'authenticated',
      app_metadata: { provider: 'email' }, user_metadata: user.user_metadata ?? {},
      created_at: '2025-09-01T10:00:00Z', identities: [] },
  }
}

// ── PostgREST-ish query evaluation ───────────────────────────────────────────
function parseVal(v) {
  if (v === 'null') return null
  if (v === 'true') return true
  if (v === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  return v
}
function getPath(row, col) {
  return col.split('.').reduce((o, k) => (o == null ? undefined : o[k]), row)
}
function matches(row, col, expr) {
  const dot = expr.indexOf('.')
  const op = expr.slice(0, dot), raw = expr.slice(dot + 1)
  const v = getPath(row, col)
  switch (op) {
    case 'eq':  return String(v) === raw || v === parseVal(raw)
    case 'neq': return !(String(v) === raw || v === parseVal(raw))
    case 'is':  return raw === 'null' ? v == null : raw === 'not.null' ? v != null : v === parseVal(raw)
    case 'in': {
      const list = raw.replace(/^\(|\)$/g, '').split(',').map(s => s.replace(/^"|"$/g, ''))
      return list.some(x => String(v) === x)
    }
    case 'gt':  return v > parseVal(raw)
    case 'gte': return v >= parseVal(raw)
    case 'lt':  return v < parseVal(raw)
    case 'lte': return v <= parseVal(raw)
    case 'like': case 'ilike': {
      const re = new RegExp('^' + raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/[*%]/g, '.*') + '$', op === 'ilike' ? 'i' : '')
      return re.test(String(v ?? ''))
    }
    case 'not': return !matches(row, col, raw)
    case 'cs': case 'cd': case 'ov': return true
    default: return true
  }
}
// split top-level by comma (respecting parens)
function splitTop(s) {
  const out = []; let depth = 0, cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) { out.push(cur); cur = '' } else cur += ch
  }
  if (cur) out.push(cur)
  return out
}
// Rename embedded relations to requested aliases: `profile:profiles(...)`, `groups!inner(...)`
function applySelect(row, select) {
  if (!row || !select || select === '*') return row
  const out = { ...row }
  for (const part of splitTop(select)) {
    const m = part.match(/^([\w]+):([\w]+)(![\w]+)?\((.*)\)$/s)
    if (m) {
      const [, alias, rel, , inner] = m
      const src = out[alias] !== undefined ? out[alias] : out[rel]
      if (src !== undefined) {
        out[alias] = Array.isArray(src) ? src.map(r => applySelect(r, inner)) : applySelect(src, inner)
      }
      continue
    }
    const m2 = part.match(/^([\w]+)(![\w]+)?\((.*)\)$/s)
    if (m2) {
      const [, rel, , inner] = m2
      if (out[rel] !== undefined) out[rel] = Array.isArray(out[rel]) ? out[rel].map(r => applySelect(r, inner)) : (out[rel] ? applySelect(out[rel], inner) : out[rel])
      continue
    }
    const m3 = part.match(/^([\w]+):([\w]+)$/)
    if (m3 && out[m3[1]] === undefined) out[m3[1]] = out[m3[2]]
  }
  return out
}

export function makeHandler({ fixtures, session, log, assetsDir, backend = SB }) {
  const seen = new Set()
  const note = (line) => { if (!seen.has(line)) { seen.add(line); log(line) } }
  const json = (route, body, status = 200, headers = {}) =>
    route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-expose-headers': 'content-range, range, x-total-count', ...headers }, body: JSON.stringify(body) })

  return async (route, request) => {
    const url = new URL(request.url())
    const method = request.method()
    if (url.origin !== backend) { note(`EXT ${method} ${url.origin}${url.pathname}`); return route.abort() }
    const p = url.pathname

    // auth
    if (p.startsWith('/auth/v1/user'))   return json(route, session ? session.user : { code: 401, msg: 'no session' }, session ? 200 : 401)
    if (p.startsWith('/auth/v1/token'))  return json(route, session ?? { error: 'invalid_grant', error_description: 'Invalid login credentials' }, session ? 200 : 400)
    if (p.startsWith('/auth/v1/logout')) return json(route, {}, 204)
    if (p.startsWith('/auth/v1/'))       { note(`AUTH ${method} ${p}`); return json(route, {}) }

    // rpc
    if (p.startsWith('/rest/v1/rpc/')) {
      const name = p.slice('/rest/v1/rpc/'.length)
      let body = {}
      try { body = JSON.parse(request.postData() || '{}') } catch {}
      note(`RPC ${name} ${JSON.stringify(body).slice(0, 140)}`)
      const fn = fixtures.rpc?.[name]
      const res = typeof fn === 'function' ? fn(body, url) : (fn ?? null)
      // Функция-заглушка может вернуть `new Error('CODE: …')` — это отказ RPC
      // в форме PostgREST (400, `message` как из RAISE EXCEPTION), чтобы клиент
      // прошёл свою ветку ошибки, а не получил `null` за успех.
      if (res instanceof Error) return json(route, { code: 'P0001', message: res.message, details: null, hint: null }, 400)
      return json(route, res)
    }
    // rest
    if (p.startsWith('/rest/v1/')) {
      const table = p.slice('/rest/v1/'.length)
      const select = url.searchParams.get('select') ?? '*'
      const filters = [...url.searchParams.entries()].filter(([k]) => !['select', 'order', 'limit', 'offset', 'or', 'and'].includes(k))
      const single = (request.headers()['accept'] || '').includes('vnd.pgrst.object')
      const prefer = request.headers()['prefer'] || ''
      note(`${method} ${table} select=${select} ${filters.map(([k, v]) => k + '=' + v).join('&')} ${prefer.includes('count') ? 'COUNT' : ''}`)
      if (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE') {
        let body = null
        try { body = JSON.parse(request.postData() || 'null') } catch {}
        const rows = Array.isArray(body) ? body : body ? [body] : []
        const withIds = rows.map((r, i) => ({ id: `new-${Date.now()}-${i}`, created_at: new Date().toISOString(), ...r }))
        if (fixtures.onWrite) fixtures.onWrite(table, method, withIds, filters)
        return json(route, single ? (withIds[0] ?? null) : withIds, method === 'POST' ? 201 : 200)
      }
      const src = fixtures.tables?.[table]
      let rows = typeof src === 'function' ? src(url) : (src ?? [])
      rows = rows.filter(r => filters.every(([k, v]) => matches(r, k, v)))
      const order = url.searchParams.get('order')
      if (order) {
        const [col, dir] = order.split('.')
        rows = [...rows].sort((a, b) => (getPath(a, col) > getPath(b, col) ? 1 : getPath(a, col) < getPath(b, col) ? -1 : 0) * (dir === 'desc' ? -1 : 1))
      }
      const total = rows.length
      const offset = Number(url.searchParams.get('offset') ?? 0)
      const limit = url.searchParams.get('limit')
      rows = rows.slice(offset, limit ? offset + Number(limit) : undefined)
      const rangeHdr = request.headers()['range']
      if (rangeHdr) { const [a, b] = rangeHdr.split('-').map(Number); rows = rows.slice(a, b + 1) }
      rows = rows.map(r => applySelect(r, select))
      const headers = {}
      if (prefer.includes('count')) headers['content-range'] = `${offset}-${Math.max(offset + rows.length - 1, 0)}/${total}`
      if (method === 'HEAD') return route.fulfill({ status: 200, headers: { ...headers, 'access-control-expose-headers': 'content-range, range', 'content-type': 'application/json' }, body: '' })
      if (single) {
        if (rows.length === 0) return json(route, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain 0 rows' }, 406)
        return json(route, rows[0], 200, headers)
      }
      return json(route, rows, 200, headers)
    }
    // storage
    if (p.startsWith('/storage/v1/')) {
      const rest = p.slice('/storage/v1/'.length)
      if (method === 'POST' && rest.startsWith('object/sign/')) {
        const objPath = rest.slice('object/sign/'.length)
        let body = {}
        try { body = JSON.parse(request.postData() || '{}') } catch {}
        if (Array.isArray(body.paths)) {
          return json(route, body.paths.map(pp => ({ path: pp, error: null, signedURL: `/object/sign/${objPath}/${pp}?token=t` })))
        }
        return json(route, { signedURL: `/object/sign/${objPath}?token=t` })
      }
      if (method === 'GET' && (rest.startsWith('object/') || rest.startsWith('render/image/'))) {
        const file = pickAsset(rest, assetsDir)
        note(`STORAGE ${rest.split('?')[0]} -> ${path.basename(file)}`)
        const type = file.endsWith('.pdf') ? 'application/pdf' : file.endsWith('.svg') ? 'image/svg+xml' : 'image/png'
        return route.fulfill({ status: 200, contentType: type, body: fs.readFileSync(file) })
      }
      // Листинг папки бакета. Без фикстуры — пустой список, как раньше.
      // `fixtures.storage[bucket]` — плоский массив объектов с ПОЛНЫМ ключом
      // (`physics-ege/kin/fig-1.png`), префикс режется здесь: так фикстуру
      // пишут один раз, а не по папке на каждую сцену.
      if (rest.startsWith('object/list/')) {
        const bucket = rest.slice('object/list/'.length).split('?')[0]
        let body = {}
        try { body = JSON.parse(request.postData() || '{}') } catch {}
        const prefix = String(body.prefix ?? '')
        note(`STORAGE list ${bucket} prefix=${prefix}`)
        return json(route, listBucket(fixtures, bucket, prefix))
      }
      // Заливка. Кладём объект в ту же фикстуру, чтобы следующий листинг
      // показал залитое — сцена «три файла в папке» снимается ровно тем же
      // действием, что делает человек, а не подложенной строкой.
      if ((method === 'POST' || method === 'PUT') && rest.startsWith('object/')) {
        const full = decodeURIComponent(rest.slice('object/'.length).split('?')[0])
        const slash = full.indexOf('/')
        const bucket = full.slice(0, slash)
        const key = full.slice(slash + 1)
        const upsert = String(request.headers()['x-upsert'] ?? '') === 'true'
        const store = bucketStore(fixtures, bucket)
        const exists = store.some(o => o.name === key)
        note(`STORAGE upload ${bucket}/${key}${upsert ? ' upsert' : ''}${exists ? ' EXISTS' : ''}`)
        if (exists && !upsert) {
          return json(route, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }, 409)
        }
        // Размер залитого файла харнесс знать НЕ может: тело уходит
        // multipart-ом, и файл, выбранный через `setInputFiles`, Playwright в
        // `postDataBuffer()` не отдаёт — там остаётся одна обвязка (282 байта
        // на любой файл). Поэтому размер `null`, а экран честно рисует «—»;
        // выдуманное число выглядело бы на снимке ошибкой приложения.
        if (!exists) store.push({ name: key, size: null, updated_at: new Date().toISOString() })
        return json(route, { Key: `${bucket}/${key}` }, 200)
      }
      note(`STORAGE ${method} ${rest}`)
      return json(route, {})
    }
    if (p.startsWith('/functions/v1/')) {
      // §232: заглушка функции может быть функцией от тела запроса — как у
      // RPC. Нужно, когда один вызов отвечает по-разному (снимок и тепловая
      // карта у `bunny-video-stats`).
      const name = p.slice('/functions/v1/'.length)
      let body = {}
      try { body = JSON.parse(request.postData() || '{}') } catch {}
      note(`FN ${method} ${p} ${JSON.stringify(body).slice(0, 140)}`)
      const fn = fixtures.functions?.[name]
      return json(route, typeof fn === 'function' ? fn(body) : (fn ?? {}))
    }
    if (p.startsWith('/realtime/')) return route.abort()
    note(`?? ${method} ${p}`)
    return json(route, [])
  }
}

/** Массив объектов бакета внутри фикстур; заводится по требованию. */
function bucketStore(fixtures, bucket) {
  if (!fixtures.storage) fixtures.storage = {}
  if (!Array.isArray(fixtures.storage[bucket])) fixtures.storage[bucket] = []
  return fixtures.storage[bucket]
}

/**
 * Ответ `object/list` по префиксу — как у настоящего Storage: файлы прямо в
 * папке отдаются строками с метаданными, вложенные папки — агрегатом без `id`
 * и без метаданных (клиент обязан уметь их отличать).
 */
function listBucket(fixtures, bucket, prefix) {
  const dir = prefix ? prefix.replace(/\/+$/, '') + '/' : ''
  const files = []
  const folders = new Set()
  for (const obj of bucketStore(fixtures, bucket)) {
    if (!obj.name.startsWith(dir)) continue
    const tail = obj.name.slice(dir.length)
    if (!tail) continue
    const cut = tail.indexOf('/')
    if (cut === -1) {
      files.push({
        name: tail, id: `id-${obj.name}`,
        updated_at: obj.updated_at ?? null, created_at: obj.updated_at ?? null, last_accessed_at: null,
        metadata: { size: obj.size ?? null, mimetype: obj.mimetype ?? 'image/png' },
      })
    } else folders.add(tail.slice(0, cut))
  }
  const folderRows = [...folders].map(name => ({ name, id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null }))
  return [...folderRows, ...files].sort((a, b) => (a.name > b.name ? 1 : a.name < b.name ? -1 : 0))
}

function pickAsset(rest, assetsDir) {
  const lower = rest.toLowerCase()
  if (lower.endsWith('.pdf')) {
    // §229: условие варианта, скан второй части, критерии — свои заглушки (если сгенерированы).
    const pick = (n) => { const f = path.join(assetsDir, n); return fs.existsSync(f) ? f : path.join(assetsDir, 'doc.pdf') }
    if (lower.includes('/condition/')) return pick('variant.pdf')
    if (lower.includes('scan')) return pick('scan.pdf')
    if (lower.includes('kriterii') || lower.includes('/criteria/')) return pick('criteria.pdf')
    return path.join(assetsDir, 'doc.pdf')
  }
  // §205: формулы в каталоге лежат ВЕКТОРОМ (.svg) — от натурального размера
  // файла зависит их размер на бумаге, поэтому подменять их растром нельзя.
  // Отдаём по имени файла: `.../formula-sys-long.svg` → `formula-sys-long.svg`.
  if (lower.endsWith('.svg')) {
    const name = decodeURIComponent(lower.split('?')[0]).split('/').pop()
    const file = path.join(assetsDir, name)
    if (fs.existsSync(file)) return file
  }
  // §202: «-small» раньше «figure» — иначе мелкий скан отдал бы крупный график
  if (lower.includes('small')) return path.join(assetsDir, 'figure-small.png')
  if (lower.includes('table')) return path.join(assetsDir, 'table.png')
  if (lower.includes('wide') || lower.includes('formula')) return path.join(assetsDir, 'formula.png')
  // §211: страница, снятая боком, — до общего правила про 'photo', иначе
  // она подменилась бы обычной прямой фотографией и поворачивать было бы
  // нечего.
  if (lower.includes('sideways')) return path.join(assetsDir, 'photo-sideways.png')
  // §252: лист проверочной «Производная» — до общего правила про 'photo'.
  if (lower.includes('photo-derivative')) return path.join(assetsDir, 'photo-derivative.png')
  if (lower.includes('photo') || lower.includes('homework') || lower.includes('submission')) return path.join(assetsDir, 'photo.png')
  return path.join(assetsDir, 'figure.png')
}

export async function newPage(browser, { session, staffProfileId, staffMode, mobilePreview = false, width = 390, height = 844 }) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    locale: 'ru-RU', timezoneId: 'Europe/Moscow',
  })
  await context.addInitScript(({ session, staffProfileId, staffMode, mobilePreview }) => {
    try {
      if (session) localStorage.setItem('sb-harness-auth-token', JSON.stringify(session))
      else localStorage.removeItem('sb-harness-auth-token')
      if (staffProfileId) {
        // Старая строковая форма — намеренно: приложение обязано читать её как
        // раньше (§181). JSON с «телефоном» — только когда он нужен сцене.
        localStorage.setItem('almiron:staff-mode:' + staffProfileId,
          mobilePreview ? JSON.stringify({ mode: staffMode || 'admin', mobilePreview: true }) : (staffMode || 'admin'))
        sessionStorage.setItem('almiron:staff-mode-chosen:' + staffProfileId, '1')
      }
    } catch {}
  }, { session, staffProfileId, staffMode, mobilePreview })
  const page = await context.newPage()
  return { context, page }
}

export function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); return d }
