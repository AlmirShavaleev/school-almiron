import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const origin = 'https://school.test'
const asset = '/assets/index-A1234567.js'
const source = readFileSync('pwa/worker.js', 'utf8')

function worker(headers: Record<string, string> = {}) {
  const handlers: Record<string, (event: object) => void> = {}
  const self = {
    addEventListener(name: string, handler: (event: object) => void) { handlers[name] = handler },
    location: { origin }, clients: { claim: vi.fn() },
  }
  const response = {
    type: 'basic', status: 200, redirected: false, clone: () => 'copy',
    headers: new Headers({ 'content-type': 'text/javascript', ...headers }),
  }
  const fetch = vi.fn(async () => response)
  const cache = { match: vi.fn(), put: vi.fn().mockResolvedValue(undefined) }
  const caches = {
    open: vi.fn(async () => cache), delete: vi.fn(),
    keys: async () => ['other', 'almiron-static-old', 'almiron-static-new'],
  }
  runInNewContext(source, { URL, self, fetch, caches, ASSETS: new Set([asset]), VERSION: 'new' })

  function request(overrides = {}) {
    let result: Promise<unknown> | undefined
    handlers.fetch({
      request: { url: origin + asset, method: 'GET', destination: 'script', cache: 'default', headers: new Headers(), ...overrides },
      respondWith(value: Promise<unknown>) { result = value },
      waitUntil: vi.fn(),
    })
    return result
  }
  return { request, cache, caches, fetch, response, handlers }
}

it('leaves navigation, API, personal data and non-build assets to the browser', () => {
  const { request, caches, fetch } = worker()
  for (const overrides of [
    { url: origin + '/student', destination: 'document' },
    { url: origin + '/rest/v1/group_students', destination: '' },
    { url: origin + '/assets/material-A1234567.js' },
    { url: origin + asset + '?token=private' },
    { url: 'https://other.test' + asset },
    { method: 'POST' }, { destination: '' }, { cache: 'reload' },
    { headers: new Headers({ Authorization: 'Bearer test' }) },
    { headers: new Headers({ Range: 'bytes=0-9' }) },
  ]) expect(request(overrides)).toBeUndefined()
  expect(caches.open).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('only stores public build assets and serves hits without another fetch', async () => {
  const { request, cache, fetch, response } = worker()
  expect(await request()).toBe(response)
  expect(cache.put).toHaveBeenCalledWith(expect.objectContaining({ url: origin + asset }), 'copy')
  cache.match.mockResolvedValue('copy')
  expect(await request()).toBe('copy')
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('does not store HTML, errors, redirects or user-specific responses', async () => {
  for (const [header, value] of [
    ['content-type', 'text/html'], ['cache-control', 'private'], ['cache-control', 'no-store'],
    ['cache-control', 'no-cache'], ['vary', 'Cookie'], ['vary', 'Authorization'],
  ]) {
    const { request, cache } = worker({ [header]: value })
    await request()
    expect(cache.put).not.toHaveBeenCalled()
  }
  const { request, response, cache } = worker()
  response.status = 401
  await request()
  response.status = 200
  response.redirected = true
  await request()
  expect(cache.put).not.toHaveBeenCalled()
})

it('still loads the asset when Cache Storage is blocked', async () => {
  const { request, response, caches } = worker()
  caches.open.mockRejectedValue(new Error('blocked'))
  expect(await request()).toBe(response)
})

it('cleans up only previous Almiron builds on activation', async () => {
  const { handlers, caches } = worker()
  const waitUntil = vi.fn()
  handlers.activate({ waitUntil })
  await waitUntil.mock.calls[0][0]
  expect(caches.delete).toHaveBeenCalledExactlyOnceWith('almiron-static-old')
})

it('launches the role dashboard standalone with correctly sized PNGs', () => {
  const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'))
  expect(manifest).toMatchObject({ start_url: '/dashboard', scope: '/', display: 'standalone' })
  for (const { src, sizes } of manifest.icons) {
    const png = readFileSync('public' + new URL(src, origin).pathname)
    expect(png.readUInt32BE(16) + 'x' + png.readUInt32BE(20)).toBe(sizes)
  }
})

it('provides actual icons at the paths Safari probes before installation', () => {
  const doc = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html')
  const href = doc.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href')
  const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'))
  expect(manifest.icons).toContainEqual(expect.objectContaining({ src: href, sizes: '180x180' }))
  const icon = readFileSync('public/apple-touch-icon.png')
  expect(icon.toString('ascii', 1, 4)).toBe('PNG')
  expect(readFileSync('public/apple-touch-icon-precomposed.png').equals(icon)).toBe(true)
  const ico = readFileSync('public/favicon.ico')
  expect(ico.readUInt16LE(2)).toBe(1)
  expect(ico.subarray(ico.readUInt32LE(18)).equals(readFileSync('public/favicon-32.png'))).toBe(true)
})
