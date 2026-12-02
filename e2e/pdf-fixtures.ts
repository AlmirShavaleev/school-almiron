// Creates and removes marked fixtures on the dedicated Playwright backend.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { testBackend } from './testBackend'

export const E2E_PREFIX = '[E2E]'

let client: SupabaseClient | null = null

async function getClient(): Promise<SupabaseClient> {
  const { url, anonKey } = testBackend()
  if (client) return client

  const c = createClient(url, anonKey)
  const { error } = await c.auth.signInWithPassword({
    email:    'physics@demo.ru',
    password: 'demo123',
  })
  if (error) throw new Error(`PDF E2E fixture auth failed: ${error.message}`)

  client = c
  return c
}

export interface FixtureSpec {
  /** Title without the [E2E] prefix — it is added automatically. */
  title:    string
  subject:  'Математика' | 'Физика'
  workType: string
  taskIds:  string[]
}

export interface CreatedFixture {
  id:    string
  title: string
}

/** Creates one [E2E]-prefixed collection via the same RPC the app itself uses. */
export async function createFixture(spec: FixtureSpec): Promise<CreatedFixture> {
  const c = await getClient()
  const title = spec.title.startsWith(E2E_PREFIX) ? spec.title : `${E2E_PREFIX} ${spec.title}`

  const { data, error } = await c.rpc('save_collection_atomic', {
    p_collection_id: null,
    p_title:         title,
    p_description:   'Disposable PDF E2E fixture — safe to delete',
    p_subject:       spec.subject,
    p_work_type:     spec.workType,
    p_items:         spec.taskIds.map((id, idx) => ({
      catalog_task_id: id,
      position:        idx + 1,
      custom_number:   null,
    })),
  })
  if (error) throw new Error(`Failed to create PDF E2E fixture "${title}": ${error.message}`)

  return { id: data as string, title }
}

/**
 * Deletes a fixture collection — refuses unless its title is confirmed to
 * carry the [E2E] marker (fetched fresh from the DB, not trusted from the
 * caller), so a bad ID can never take out real user data.
 */
export async function deleteFixture(id: string): Promise<'deleted' | 'skipped_not_e2e' | 'already_gone'> {
  const c = await getClient()

  const { data: row, error: fetchError } = await c
    .from('task_collections')
    .select('id, title')
    .eq('id', id)
    .maybeSingle()

  if (fetchError) throw new Error(`Failed to look up fixture ${id} before delete: ${fetchError.message}`)
  if (!row) return 'already_gone'
  if (!row.title.startsWith(E2E_PREFIX)) return 'skipped_not_e2e'

  // ON DELETE CASCADE on task_collection_items.collection_id — no need to
  // delete items separately.
  const { error: deleteError } = await c.from('task_collections').delete().eq('id', id)
  if (deleteError) throw new Error(`Failed to delete fixture ${id}: ${deleteError.message}`)

  return 'deleted'
}

/** Best-effort cleanup for a list of IDs — never throws, logs failures. */
export async function deleteFixtures(ids: string[]): Promise<void> {
  for (const id of ids) {
    try {
      const result = await deleteFixture(id)
      console.log(`[pdf-fixtures] cleanup ${id}: ${result}`)
    } catch (err) {
      // Cleanup must not abort mid-list just because one row failed —
      // log and keep going so a single flaky delete doesn't leak the rest.
      console.error(`[pdf-fixtures] cleanup ${id} FAILED:`, err)
    }
  }
}
