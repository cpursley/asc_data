import pg from 'pg'
import { resolveDatabaseUrl } from './database_url.mjs'

export async function connectFromEnv() {
  const url = resolveDatabaseUrl(process.env.DATABASE_URL)
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return {
    query: (sql, params) => client.query(sql, params),
    exec: async (sql) => { await client.query(sql) },
    close: () => client.end(),
  }
}
