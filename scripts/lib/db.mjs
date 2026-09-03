import pg from 'pg'

export async function connectFromEnv() {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set')
  }
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return {
    query: (sql) => client.query(sql),
    exec: async (sql) => { await client.query(sql) },
    close: () => client.end(),
  }
}
