/** Unit tests use fixtures. Reject accidental remote calls before sending any request. */
export function offlineFetch(fetchLocal: typeof fetch): typeof fetch {
  return async (input, init) => {
    const address = input instanceof Request ? input.url : String(input)
    const url = new URL(address, window.location.href)
    if ((url.protocol === 'http:' || url.protocol === 'https:')
      && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error(`Unexpected network request in Vitest: ${url.origin}${url.pathname}`)
    }
    return fetchLocal(input, init)
  }
}
