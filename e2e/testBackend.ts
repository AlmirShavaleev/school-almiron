import { CLOUD_SUPABASE_URL } from '../src/lib/cloudProject'

export function testBackend() {
  const raw = process.env.E2E_SUPABASE_URL
  const anonKey = process.env.E2E_SUPABASE_ANON_KEY
  if (!raw || !anonKey) throw new Error('Set E2E_SUPABASE_URL and E2E_SUPABASE_ANON_KEY for a seeded test project.')
  const url = new URL(raw)
  const local = ['127.0.0.1', 'localhost'].includes(url.hostname)
  const hosted = url.protocol === 'https:' && /^[a-z0-9]+\.supabase\.co$/.test(url.hostname)
  if ((!local && !hosted) || url.hostname === new URL(CLOUD_SUPABASE_URL).hostname)
    throw new Error('The Playwright fixtures require a local or dedicated Supabase test project.')
  return { url: url.origin, anonKey }
}
