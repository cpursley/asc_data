/**
 * Which tinbase engine this platform can run.
 *
 * tinbase's native engine builds only *-apple-darwin and *-unknown-linux-gnu and
 * throws on anything else, so Windows must use PGlite (WASM). PGlite is real
 * Postgres, but it runs in-process and speaks no wire protocol — which is why it
 * cannot offer a DATABASE_URL for the loaders.
 */

const NATIVE_PLATFORMS = new Set(['darwin', 'linux'])

export function selectEngineKind(platform = process.platform, env = process.env) {
  const forced = env.TINBASE_ENGINE
  if (forced) {
    if (forced === 'native') return 'native'
    if (forced === 'wasm' || forced === 'pglite') return 'pglite'
    throw new Error(
      `TINBASE_ENGINE must be "native", "wasm" or "pglite" (got "${forced}")`,
    )
  }
  return NATIVE_PLATFORMS.has(platform) ? 'native' : 'pglite'
}

/** Only the native engine runs a real postgres process with a socket. */
export function supportsDatabaseUrl(kind) {
  return kind === 'native'
}
