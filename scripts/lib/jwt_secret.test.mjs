import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveJwtSecret } from './jwt_secret.mjs'

test('explicit JWT secret stays stable', () => {
  assert.deepEqual(resolveJwtSecret({ TINBASE_JWT_SECRET: 'fixed' }), {
    secret: 'fixed',
    generated: false,
  })
})

test('missing JWT secret generates 32 random bytes as hex', () => {
  assert.deepEqual(resolveJwtSecret({}, () => Buffer.alloc(32, 0xab)), {
    secret: 'ab'.repeat(32),
    generated: true,
  })
})
