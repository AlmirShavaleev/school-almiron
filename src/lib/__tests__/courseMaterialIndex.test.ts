import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

it('keeps course cards under caller RLS, omits file URLs and never truncates an index', async () => {
  const db = new PGlite()
  const topic = '10000000-0000-4000-8000-000000000001'
  const sql = readFileSync(resolve(import.meta.dirname, '../../../supabase/migrations/20261215203000_course_material_index.sql'), 'utf8')
  try {
    await db.exec(`
      create role anon; create role authenticated;
      create table topic_material_items(topic_id uuid, kind text, section text,
        url text, position int, file_name text, is_visible boolean, track text);
      grant select on topic_material_items to authenticated;
      alter table topic_material_items enable row level security;
      create policy allowed on topic_material_items for select to authenticated
        using (section is distinct from 'solution' and current_setting('test.allowed',true) = 'yes');
      insert into topic_material_items values
        ('${topic}','file','theory','private',1,'file.pdf',true,'ege'),
        ('${topic}','file','theory','other',2,'more.pdf',true,'ege'),
        ('${topic}','file','solution','locked',3,null,true,'ege'),
        ('${topic}','file','criteria',null,4,null,false,'ege'),
        ('${topic}','file','notes',null,5,null,true,'training'),
        ('${topic}','video',null,'video',6,'thumbnail.jpg',true,'ege');
      ${sql}
      set role authenticated;
    `)
    const read = async () => (await db.query<{ cards: unknown }>(
      'select course_material_index(array[$1::uuid]) cards', [topic],
    )).rows[0].cards
    expect(await read()).toEqual([])
    await db.exec("set test.allowed='yes'")
    expect(await read()).toEqual(expect.arrayContaining([
      { topic_id: topic, kind: 'file', section: 'theory' },
      { topic_id: topic, kind: 'video', url: 'video', position: 6, file_name: 'thumbnail.jpg' },
    ]))
    expect(await read()).toHaveLength(2)
    await db.exec(`
      reset role;
      insert into topic_material_items
        select '${topic}','video',null,'v'||i,i,null,true,'ege' from generate_series(1,1001) i;
      set role authenticated;
    `)
    expect(await read()).toHaveLength(1003)
    await db.exec(`
      reset role;
      insert into topic_material_items
        select '${topic}','video',null,'v'||i,i,null,true,'ege' from generate_series(1002,3000) i;
      set role authenticated;
    `)
    expect(await read()).toBeNull()
    await db.exec('reset role; set role anon')
    await expect(read()).rejects.toMatchObject({ code: '42501' })
  } finally { await db.close() }
}, 30000)
