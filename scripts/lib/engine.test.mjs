import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectEngineKind, supportsDatabaseUrl } from './engine.mjs'

test('native on macOS and Linux, PGlite on Windows', () => {
  assert.equal(selectEngineKind('darwin', {}), 'native')
  assert.equal(selectEngineKind('linux', {}), 'native')
  assert.equal(selectEngineKind('win32', {}), 'pglite')
})

test('an unknown platform falls back to PGlite rather than crashing', () => {
  // tinbase's native engine throws for anything but darwin/linux, so PGlite is
  // the only safe default for a platform we have not seen.
  assert.equal(selectEngineKind('freebsd', {}), 'pglite')
})

test('TINBASE_ENGINE overrides the platform default in both directions', () => {
  assert.equal(selectEngineKind('darwin', { TINBASE_ENGINE: 'wasm' }), 'pglite')
  assert.equal(selectEngineKind('darwin', { TINBASE_ENGINE: 'pglite' }), 'pglite')
  assert.equal(selectEngineKind('win32', { TINBASE_ENGINE: 'native' }), 'native')
})

test('an unrecognised TINBASE_ENGINE value is rejected, not silently ignored', () => {
  assert.throws(() => selectEngineKind('darwin', { TINBASE_ENGINE: 'sqlite' }), /TINBASE_ENGINE/)
})

test('only the native engine can offer a DATABASE_URL', () => {
  // PGlite is in-process: no wire protocol, so loaders cannot connect.
  assert.equal(supportsDatabaseUrl('native'), true)
  assert.equal(supportsDatabaseUrl('pglite'), false)
})
