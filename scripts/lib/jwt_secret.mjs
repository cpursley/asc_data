import { randomBytes } from 'node:crypto'

export function resolveJwtSecret(env = process.env, randomBytesFn = randomBytes) {
  if (env.TINBASE_JWT_SECRET) {
    return { secret: env.TINBASE_JWT_SECRET, generated: false }
  }

  return { secret: randomBytesFn(32).toString('hex'), generated: true }
}
