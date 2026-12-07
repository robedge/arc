import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openDatabase } from '../../../src/main/db/client'
import { useTempDir } from '../helpers/temp-dir'
import { realMigrations } from './helpers'

const dir = useTempDir()

function open() {
  const opened = openDatabase({ dbPath: join(dir(), 'arc.db'), migrationsFolder: realMigrations })
  const s = opened.sqlite
  s.prepare('INSERT INTO groups (id,name,name_key,created_at,updated_at) VALUES (?,?,?,?,?)').run(
    'g1',
    'G',
    'g',
    1,
    1
  )
  s.prepare(
    `INSERT INTO sessions (id,group_id,name,mode,worker_limit,status,created_at,last_active_at)
     VALUES ('s1','g1','a','autonomous',2,'active',1,1)`
  ).run()
  s.prepare(
    `INSERT INTO session_projects (id,session_id,project_path,project_name) VALUES (1,'s1','/r','r')`
  ).run()
  return s
}

const addPr = (s: ReturnType<typeof open>, id: string, number: number, state = 'open') =>
  s
    .prepare(
      `INSERT INTO session_pull_requests
       (id,session_project_id,host,repo_ref,number,url,title,state,target_branch,opened_by,created_at)
       VALUES (?,1,'github','o/r',?,'u','t',?,'main','arc',1)`
    )
    .run(id, number, state)

describe('migration 0034_pull_requests', () => {
  it('creates the three tables and their partial indexes', () => {
    const s = open()
    const names = (
      s
        .prepare(
          `SELECT name FROM sqlite_master WHERE name IN
           ('session_pull_requests','pr_checks','pr_comments','session_pull_requests_live_idx',
            'pr_comments_line_idx','pr_comments_new_idx','pr_checks_pr_state_idx')`
        )
        .all() as { name: string }[]
    ).map((r) => r.name)
    expect(names).toHaveLength(7)
    s.close()
  })

  it('enforces uniques and check constraints', () => {
    const s = open()
    addPr(s, 'p1', 1)
    expect(() => addPr(s, 'p2', 1)).toThrow()
    expect(() => addPr(s, 'p3', 2, 'bogus')).toThrow()
    const check = s.prepare(
      `INSERT INTO pr_checks (id,pull_request_id,name,state) VALUES (?,'p1',?,?)`
    )
    check.run('c1', 'build', 'passed')
    expect(() => check.run('c2', 'build', 'failed')).toThrow()
    expect(() => check.run('c3', 'lint', 'bogus')).toThrow()
    const comment = s.prepare(
      `INSERT INTO pr_comments (id,pull_request_id,external_id,author,body,body_hash,created_at,updated_at)
       VALUES (?,'p1',?,'a','b','h',1,1)`
    )
    comment.run('m1', 'x')
    expect(() => comment.run('m2', 'x')).toThrow()
    s.close()
  })

  it('cascades from the session and sets message_id null when the message goes', () => {
    const s = open()
    addPr(s, 'p1', 1)
    s.prepare(
      `INSERT INTO pr_checks (id,pull_request_id,name,state) VALUES ('c1','p1','b','passed')`
    ).run()
    s.prepare(
      `INSERT INTO messages (id,session_id,role,content,state,created_at,updated_at)
       VALUES (7,'s1','user','x','complete',1,1)`
    ).run()
    s.prepare(
      `INSERT INTO pr_comments (id,pull_request_id,external_id,author,body,body_hash,created_at,updated_at,message_id)
       VALUES ('m1','p1','x','a','b','h',1,1,7)`
    ).run()
    s.prepare('DELETE FROM messages WHERE id = 7').run()
    expect(s.prepare('SELECT message_id FROM pr_comments').get()).toEqual({ message_id: null })
    s.prepare(`DELETE FROM sessions WHERE id = 's1'`).run()
    for (const t of ['session_pull_requests', 'pr_checks', 'pr_comments']) {
      expect(s.prepare(`SELECT count(*) AS n FROM ${t}`).get()).toEqual({ n: 0 })
    }
    s.close()
  })
})
