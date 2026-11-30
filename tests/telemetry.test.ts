import { createHouston } from '@rocketflare/houston-otel'
import { houstonMiddleware } from '@rocketflare/houston-otel/hono'
import { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import pkg from '../package.json' with { type: 'json' }
import { createTelemetry, telemetryOptions } from '../src/services/telemetry'

const ON = { HOUSTON_OTLP_ENDPOINT: 'https://houston.example.com', HOUSTON_API_KEY: 'test-key' }

describe('telemetry config', () => {
  it('is off by default', () => {
    expect(telemetryOptions({})).toBeNull()
    expect(createTelemetry({}).enabled).toBe(false)
  })

  it('stays off with only one of endpoint and key', () => {
    expect(createTelemetry({ HOUSTON_OTLP_ENDPOINT: ON.HOUSTON_OTLP_ENDPOINT }).enabled).toBe(false)
    expect(createTelemetry({ HOUSTON_API_KEY: ON.HOUSTON_API_KEY }).enabled).toBe(false)
  })

  it('is on with both, with drizby defaults', () => {
    const options = telemetryOptions({ ...ON, NODE_ENV: 'production' })
    expect(options).toMatchObject({
      endpoint: ON.HOUSTON_OTLP_ENDPOINT,
      serviceName: 'drizby',
      serviceVersion: pkg.version,
      environment: 'production',
      background: true,
    })
    expect(createTelemetry(ON).enabled).toBe(true)
  })

  it('honours HOUSTON_ENABLED=false and HOUSTON_SERVICE_NAME', () => {
    expect(createTelemetry({ ...ON, HOUSTON_ENABLED: 'false' }).enabled).toBe(false)
    expect(telemetryOptions({ ...ON, HOUSTON_SERVICE_NAME: 'bi-prod' })?.serviceName).toBe(
      'bi-prod'
    )
  })

  it('sends request spans to the configured endpoint only when on', async () => {
    const sent: string[] = []
    const fakeFetch = (async (url: string | URL | Request) => {
      sent.push(String(url))
      return new Response(null, { status: 200 })
    }) as typeof fetch
    const houston = createHouston({ ...telemetryOptions(ON)!, fetch: fakeFetch })
    const app = new Hono()
    app.use('*', houstonMiddleware(houston))
    app.get('/x', c => c.text('ok'))

    expect((await app.request('/x')).status).toBe(200)
    await houston.shutdown()
    expect(sent).toContain('https://houston.example.com/v1/traces')
  })
})

describe('app with telemetry off', () => {
  let app: Hono
  const fetchSpy = vi.spyOn(globalThis, 'fetch')

  beforeAll(async () => {
    vi.stubEnv('DATABASE_PATH', ':memory:')
    // empty counts as unset
    vi.stubEnv('HOUSTON_OTLP_ENDPOINT', '')
    vi.stubEnv('HOUSTON_API_KEY', '')
    const db = await import('../src/db/index')
    db.runMigrations()
    app = (await import('../app')).default as unknown as Hono
  })

  afterEach(() => fetchSpy.mockClear())
  afterAll(() => {
    vi.unstubAllEnvs()
    fetchSpy.mockRestore()
  })

  it('serves requests and sends nothing', async () => {
    const { houston } = await import('../src/services/telemetry')
    expect(houston.enabled).toBe(false)

    expect((await app.request('/health')).status).toBe(200)
    expect((await app.request('/api/branding')).status).toBe(200)
    expect((await app.request('/api/connections')).status).toBe(401)
    await houston.shutdown()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
