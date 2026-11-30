/**
 * Telemetry — optional traces, logs and metrics to a houston instance over OTLP.
 * Strictly opt-in: off (no-op, nothing sent) unless HOUSTON_OTLP_ENDPOINT and HOUSTON_API_KEY are both set.
 * Never sends SQL parameter values, prompts, completions, headers or request bodies.
 */

import {
  type Houston,
  type HoustonOptions,
  createHouston,
  disabledHouston,
  houstonOptionsFromEnv,
} from '@rocketflare/houston-otel'
import pkg from '../../package.json' with { type: 'json' }

/** Resolve houston options from the environment; null means telemetry is off. */
export function telemetryOptions(
  env: Record<string, string | undefined> = process.env
): HoustonOptions | null {
  return houstonOptionsFromEnv(env, {
    serviceName: 'drizby',
    serviceVersion: pkg.version,
    environment: env.NODE_ENV || 'development',
    // A long-lived Node process has no waitUntil: flush in the background so responses never wait on export
    background: true,
    onExportError: (err, signal) => {
      console.warn(`[telemetry] ${signal} export failed:`, err instanceof Error ? err.message : err)
    },
  })
}

/** Create a client from the environment: the disabled (no-op) client when telemetry is off. */
export function createTelemetry(env: Record<string, string | undefined> = process.env): Houston {
  const options = telemetryOptions(env)
  return options ? createHouston(options) : disabledHouston
}

/** The process-wide client. */
export const houston = createTelemetry()

/** Record an unexpected error as a structured log (alongside the existing console output). */
export function reportError(
  message: string,
  error: unknown,
  attributes?: Parameters<Houston['log']['error']>[1]
) {
  houston.log.error(message, attributes, error)
}
