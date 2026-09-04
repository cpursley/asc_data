import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, rename, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOCKET_FILE = '.s.PGSQL.5432'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const MAX_MACOS_SOCKET_PATH_LENGTH = 100

export function stableSocketDirForProject(projectRoot = ROOT, tempDirectory = tmpdir()) {
  const projectHash = createHash('sha256')
    .update(resolve(projectRoot))
    .digest('hex')
    .slice(0, 12)
  const socketDir = join(resolve(tempDirectory), `asc-${projectHash}`)
  if (Buffer.byteLength(join(socketDir, SOCKET_FILE), 'utf8') > MAX_MACOS_SOCKET_PATH_LENGTH) {
    throw new Error(`stable Unix socket path is too long: ${socketDir}`)
  }
  return socketDir
}

export function databaseUrlForSocketDir(socketDir) {
  return `postgres://postgres@/postgres?host=${encodeURIComponent(socketDir)}`
}

function unixSocketDirFromDatabaseUrl(databaseUrl) {
  if (!/^postgres(?:ql)?:\/\//i.test(databaseUrl)) return null
  const queryStart = databaseUrl.indexOf('?')
  if (queryStart < 0) return null
  const host = new URLSearchParams(databaseUrl.slice(queryStart + 1)).get('host')
  return host?.startsWith('/') ? host : null
}

function isCurrentTinbaseSocketDir(socketDir, tempDirectory) {
  const absoluteSocketDir = resolve(socketDir)
  return (
    dirname(absoluteSocketDir) === resolve(tempDirectory)
    && /^tb-[A-Za-z0-9]{6}$/.test(basename(absoluteSocketDir))
  )
}

/**
 * Prefer an explicit connection target, except for a stale private tinbase
 * socket from an earlier boot. Those directories are intentionally ephemeral;
 * the project-owned stable link is the durable local target.
 */
export function resolveDatabaseUrl(
  databaseUrl,
  {
    stableSocketDir,
    tempDirectory = tmpdir(),
    socketExists = existsSync,
  } = {},
) {
  const fallbackUrl = () => databaseUrlForSocketDir(
    stableSocketDir ?? stableSocketDirForProject(),
  )
  if (!databaseUrl) return fallbackUrl()

  const socketDir = unixSocketDirFromDatabaseUrl(databaseUrl)
  if (
    socketDir
    && isCurrentTinbaseSocketDir(socketDir, tempDirectory)
    && !socketExists(join(socketDir, SOCKET_FILE))
  ) {
    return fallbackUrl()
  }

  return databaseUrl
}

/**
 * Reads the exact native socket Postgres published for this project's data
 * directory. The pid file's second and fifth lines are its data and socket
 * directories respectively.
 */
export function nativeSocketDirFromPostmasterPid({
  dataDir,
  pidContents = readFileSync(join(dataDir, 'postmaster.pid'), 'utf8'),
  socketExists = existsSync,
}) {
  const lines = pidContents.split(/\r?\n/)
  const recordedDataDir = lines[1]?.trim()
  if (!recordedDataDir || resolve(recordedDataDir) !== resolve(dataDir)) {
    throw new Error(`postmaster.pid belongs to a different data directory than ${dataDir}`)
  }

  const socketDir = lines[4]?.trim()
  if (!socketDir || !socketExists(join(socketDir, SOCKET_FILE))) {
    throw new Error(`native Postgres socket was not found for ${dataDir}`)
  }
  return socketDir
}

/**
 * Publish through a sibling link and rename it over the previous project link.
 * Existing ordinary files or directories are rejected rather than replaced.
 */
export async function pointStableSocketAt({
  stableSocketDir,
  socketDir,
  temporaryLinkPath,
  createSymlink = symlink,
  renamePath = rename,
  remove = unlink,
}) {
  const targetStableSocketDir = stableSocketDir ?? stableSocketDirForProject()
  const targetTemporaryLinkPath = temporaryLinkPath ?? join(
    dirname(targetStableSocketDir),
    `.${basename(targetStableSocketDir)}-${randomUUID()}.tmp`,
  )
  try {
    const current = await lstat(targetStableSocketDir)
    if (!current.isSymbolicLink()) {
      throw new Error(
        `cannot update stable socket at ${targetStableSocketDir}: expected a symbolic link`,
      )
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  try {
    await createSymlink(socketDir, targetTemporaryLinkPath)
    await renamePath(targetTemporaryLinkPath, targetStableSocketDir)
  } catch (error) {
    await remove(targetTemporaryLinkPath).catch(() => {})
    throw error
  }
}
