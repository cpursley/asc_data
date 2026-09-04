#!/usr/bin/env node
// Print the anon / service_role keys without booting the real stack.
//
// Studio at /_/ asks for the service_role key on first visit and there is no
// way to skip that prompt -- tinbase exposes no auto-login option. What makes
// it a one-time chore rather than a per-restart one is TINBASE_JWT_SECRET: the
// keys are plain HS256 JWTs signed with it, carrying a ten-year expiry and no
// binding to a particular server process. Any key ever minted from that secret
// stays valid, so Studio only asks again if the browser's stored copy is
// cleared -- or if the secret changes, which invalidates every previously
// issued key at once.
//
// Because validation needs nothing but the secret, this script mints from a
// throwaway in-memory PGlite backend instead of the real database: the keys it
// prints are accepted by the running native server exactly the same. That
// keeps it fast, and safe to run while `pnpm dev` holds the pgdata lock.
import { createBackend, createPgliteEngine } from 'tinbase'

if (!process.env.TINBASE_JWT_SECRET) {
  console.error(
    'TINBASE_JWT_SECRET is not set, so these keys would not match the ones\n' +
    '`pnpm dev` mints. Set it in .env (see .env.example) and retry.',
  )
  process.exit(1)
}

const backend = await createBackend({
  engine: await createPgliteEngine(),
  jwtSecret: process.env.TINBASE_JWT_SECRET,
})

try {
  console.log(`\nanon key      ${backend.anonKey}`)
  console.log(`service_role  ${backend.serviceRoleKey}\n`)
  console.log('Sign in to Studio (http://127.0.0.1:54321/_/) with service_role.')
  console.log('It stays valid across restarts -- you only paste it once.')
} finally {
  await backend.close()
}
