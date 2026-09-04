import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readlink, readdir, rm, symlink } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { publishAndServe } from '../dev.mjs'
import {
  databaseUrlForSocketDir,
  nativeSocketDirFromPostmasterPid,
  pointStableSocketAt,
  resolveDatabaseUrl,
  stableSocketDirForProject,
} from './database_url.mjs'

const stableSocketDir = '/project/.tinbase/socket'
const stableDatabaseUrl = databaseUrlForSocketDir(stableSocketDir)

test('uses the project stable socket URL when DATABASE_URL is missing', () => {
  assert.equal(
    resolveDatabaseUrl(undefined, { stableSocketDir }),
    stableDatabaseUrl,
  )
})

test('keeps an explicit TCP DATABASE_URL authoritative', () => {
  const tcpUrl = 'postgres://app:secret@db.example.test:5432/asc_data?sslmode=require'

  assert.equal(
    resolveDatabaseUrl(tcpUrl, { stableSocketDir }),
    tcpUrl,
  )
})

test('keeps a live explicit Unix socket DATABASE_URL authoritative', () => {
  const socketDir = '/run/postgresql'
  const socketUrl = databaseUrlForSocketDir(socketDir)

  assert.equal(
    resolveDatabaseUrl(socketUrl, {
      stableSocketDir,
      socketExists: (path) => path === `${socketDir}/.s.PGSQL.5432`,
    }),
    socketUrl,
  )
})

test('replaces a dead current-tmpdir tinbase socket URL with the project stable socket URL', () => {
  const staleUrl = databaseUrlForSocketDir('/tmp/tb-AbCd12')

  assert.equal(
    resolveDatabaseUrl(staleUrl, {
      stableSocketDir,
      tempDirectory: '/tmp',
      socketExists: () => false,
    }),
    stableDatabaseUrl,
  )
})

test('keeps a dead tb-* Unix socket outside the current temp directory authoritative', () => {
  const socketUrl = databaseUrlForSocketDir('/srv/tb-production')

  assert.equal(
    resolveDatabaseUrl(socketUrl, {
      stableSocketDir,
      tempDirectory: '/tmp',
      socketExists: () => false,
    }),
    socketUrl,
  )
})

test('does not redirect a non-Postgres URL with a stale tinbase-looking host parameter', () => {
  const url = 'mysql://user@localhost/data?host=%2Ftmp%2Ftb-AbCd12'

  assert.equal(
    resolveDatabaseUrl(url, {
      stableSocketDir,
      tempDirectory: '/tmp',
      socketExists: () => false,
    }),
    url,
  )
})

test('reads the exact native socket from this data directory postmaster pid', () => {
  const dataDir = '/project/.tinbase/pgdata'
  const socketDir = '/tmp/tb-AbCd12'
  const pid = `123\n${dataDir}\n0\n5432\n${socketDir}\n`

  assert.equal(
    nativeSocketDirFromPostmasterPid({
      dataDir,
      pidContents: pid,
      socketExists: (path) => path === `${socketDir}/.s.PGSQL.5432`,
    }),
    socketDir,
  )
})

test('rejects a postmaster pid for another native data directory', () => {
  assert.throws(
    () => nativeSocketDirFromPostmasterPid({
      dataDir: '/project/.tinbase/pgdata',
      pidContents: '123\n/other/.tinbase/pgdata\n0\n5432\n/tmp/tb-AbCd12\n',
      socketExists: () => true,
    }),
    /different data directory/,
  )
})

test('rejects a postmaster pid whose recorded socket is absent', () => {
  assert.throws(
    () => nativeSocketDirFromPostmasterPid({
      dataDir: '/project/.tinbase/pgdata',
      pidContents: '123\n/project/.tinbase/pgdata\n0\n5432\n/tmp/tb-AbCd12\n',
      socketExists: () => false,
    }),
    /socket was not found/,
  )
})

test('derives a deterministic short runtime socket link for each project', () => {
  const first = stableSocketDirForProject('/project/asc-data', '/tmp')
  const again = stableSocketDirForProject('/project/asc-data', '/tmp')
  const other = stableSocketDirForProject('/project/other-project', '/tmp')

  assert.equal(first, again)
  assert.notEqual(first, other)
  assert.match(first, /^\/tmp\/asc-[a-f0-9]{12}$/)
  assert.ok(`${first}/.s.PGSQL.5432`.length <= 100)
})

test('rejects a runtime socket link that exceeds the macOS-safe path limit', () => {
  assert.throws(
    () => stableSocketDirForProject('/project/asc-data', `/${'x'.repeat(100)}`),
    /too long/,
  )
})

test('uses UTF-8 bytes rather than JavaScript characters for the socket path limit', () => {
  const tempDirectory = `/${'é'.repeat(45)}`
  const candidateSocketPath = join(
    resolve(tempDirectory),
    `asc-${'a'.repeat(12)}`,
    '.s.PGSQL.5432',
  )

  assert.ok(candidateSocketPath.length <= 100)
  assert.ok(Buffer.byteLength(candidateSocketPath, 'utf8') > 100)
  assert.throws(
    () => stableSocketDirForProject('/project/asc-data', tempDirectory),
    /too long/,
  )
})

test('imports the PGlite dev path without evaluating an overlong stable socket path', () => {
  const overlongTmpdir = `/${'x'.repeat(100)}`

  assert.doesNotThrow(() => {
    execFileSync(
      process.execPath,
      ['--input-type=module', '--eval', "await import('./scripts/dev.mjs')"],
      {
        cwd: process.cwd(),
        env: { ...process.env, TINBASE_ENGINE: 'pglite', TMPDIR: overlongTmpdir },
        stdio: 'pipe',
      },
    )
  })
})

test('keeps an explicit non-tinbase Unix socket URL when it is not live', () => {
  const socketUrl = databaseUrlForSocketDir('/run/postgresql')

  assert.equal(
    resolveDatabaseUrl(socketUrl, {
      stableSocketDir,
      socketExists: () => false,
    }),
    socketUrl,
  )
})

test('repoints the stable socket link from a prior native boot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'database-url-'))
  const stableSocketDir = join(root, 'socket')
  const oldSocketDir = join(root, 'tb-old')
  const currentSocketDir = join(root, 'tb-current')
  try {
    await symlink(oldSocketDir, stableSocketDir)

    await pointStableSocketAt({ stableSocketDir, socketDir: currentSocketDir })

    assert.equal(await readlink(stableSocketDir), currentSocketDir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserves an ordinary path instead of replacing it with the stable socket link', async () => {
  const root = await mkdtemp(join(tmpdir(), 'database-url-'))
  const stableSocketDir = join(root, 'socket')
  try {
    await mkdir(stableSocketDir)

    await assert.rejects(
      pointStableSocketAt({ stableSocketDir, socketDir: join(root, 'tb-current') }),
      /expected a symbolic link/,
    )

    assert.equal((await lstat(stableSocketDir)).isDirectory(), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cleans up a failed sibling temporary link without replacing the current link', async () => {
  const root = await mkdtemp(join(tmpdir(), 'database-url-'))
  const stableSocketDir = join(root, 'socket')
  const oldSocketDir = join(root, 'tb-old')
  const temporaryLinkPath = join(root, '.socket-next')
  try {
    await symlink(oldSocketDir, stableSocketDir)

    await assert.rejects(
      pointStableSocketAt({
        stableSocketDir,
        socketDir: join(root, 'tb-current'),
        temporaryLinkPath,
        renamePath: async () => { throw new Error('publish failed') },
      }),
      /publish failed/,
    )

    assert.equal(await readlink(stableSocketDir), oldSocketDir)
    assert.equal((await readdir(root)).includes('.socket-next'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('closes the backend when native socket publication fails before HTTP starts', async () => {
  const calls = []
  const backend = { close: async () => calls.push('close backend') }

  await assert.rejects(
    publishAndServe({
      backend,
      publishDatabaseUrl: async () => {
        calls.push('publish')
        throw new Error('publish failed')
      },
      serveBackend: async () => {
        calls.push('serve')
      },
    }),
    /publish failed/,
  )

  assert.deepEqual(calls, ['publish', 'close backend'])
})

test('closes the backend when HTTP startup fails after socket publication', async () => {
  const calls = []
  const backend = { close: async () => calls.push('close backend') }

  await assert.rejects(
    publishAndServe({
      backend,
      publishDatabaseUrl: async () => {
        calls.push('publish')
        return 'postgres://postgres@/postgres'
      },
      serveBackend: async () => {
        calls.push('serve')
        throw new Error('serve failed')
      },
    }),
    /serve failed/,
  )

  assert.deepEqual(calls, ['publish', 'serve', 'close backend'])
})
