/**
 * Drizby server entry point
 */

import 'dotenv/config'
import { serve } from '@hono/node-server'
import { instrumentFetch } from '@rocketflare/houston-otel/fetch'
import app, { initializeConnections } from '../app'
import { db, runMigrations } from './db/index'
import { runAutoSetup } from './services/auto-setup'
import { logEmailConfig } from './services/email'
import { cleanupExpiredOAuthData } from './services/oauth-cleanup'
import { houston, reportError } from './services/telemetry'

// Outbound fetch spans (AI providers, email, OAuth); no-op when telemetry is off.
// traceparent is never sent to third parties (propagateTo defaults to none).
instrumentFetch(houston)

// Validate required production secrets
if (process.env.NODE_ENV === 'production' && !process.env.ENCRYPTION_SECRET) {
  throw new Error(
    '[FATAL] ENCRYPTION_SECRET is not set. The server cannot start in production without a stable encryption key. Set the ENCRYPTION_SECRET environment variable.'
  )
}
if (process.env.NODE_ENV === 'production' && !process.env.APP_URL) {
  throw new Error(
    '[FATAL] APP_URL is not set. Required in production for OAuth metadata endpoints. Set the APP_URL environment variable (e.g. https://drizby.example.com).'
  )
}

// In Docker, NODE_PORT is the internal port (Caddy proxies from PORT)
// In dev/standalone, PORT is used directly
const port = Number.parseInt(process.env.NODE_PORT || process.env.PORT || '3461')

async function start() {
  // Run migrations
  console.log('Running migrations...')
  runMigrations()

  // Auto-setup: create admin if ADMIN_EMAIL + RESEND_API_KEY are set
  await runAutoSetup(db)

  logEmailConfig()

  console.log(`Starting Drizby server on http://localhost:${port}`)
  console.log(`Analytics API: http://localhost:${port}/cubejs-api/v1/meta`)

  // Start server FIRST so it accepts requests immediately
  const server = serve({
    fetch: app.fetch,
    port,
  })

  console.log(`Server running on port ${port}`)

  // Initialize connections and compile cubes in the background
  houston
    .run(() => houston.span('job initialize-connections', initializeConnections))
    .catch(err => {
      console.error('Connection initialization failed:', err)
      reportError('Connection initialization failed', err)
    })

  // Periodic cleanup of expired OAuth tokens and auth codes (every hour)
  setInterval(() => {
    houston.run(() =>
      houston.span('job oauth-cleanup', async () => {
        try {
          const result = await cleanupExpiredOAuthData(db)
          if (result.tokens > 0 || result.codes > 0) {
            console.log(
              `[oauth-cleanup] Removed ${result.tokens} expired tokens, ${result.codes} expired auth codes`
            )
          }
        } catch (err) {
          console.error('[oauth-cleanup] Error:', err)
          reportError('OAuth cleanup failed', err)
        }
      })
    )
  }, 60 * 60_000).unref()

  // With telemetry on, flush what's pending before exiting. Off, the default signal behaviour is unchanged.
  if (houston.enabled) {
    for (const [signal, code] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
    ] as const) {
      process.once(signal, () => {
        server.close()
        houston.shutdown({ timeoutMs: 5_000 }).finally(() => process.exit(code))
      })
    }
  }
}

start().catch(err => {
  console.error('Failed to start server:', err)
  process.exit(1)
})
