/**
 * AI provider abstraction — calls configured AI provider to generate text.
 * Extracted from schema-files.ts for reuse by metabase-import and other routes.
 * Each call is a gen_ai span when telemetry is on (provider, model, token counts, finish reasons; never content).
 */

import { type GenAiResponse, traceGenAi } from '@rocketflare/houston-otel/genai'
import { houston } from './telemetry'

export interface AISettings {
  provider?: string
  apiKey?: string
  model?: string
  baseUrl?: string
}

/** Gemini generateContent response: the fields read here. */
export interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
  modelVersion?: string
  responseId?: string
}

/** Counts and ids from an Anthropic message (never its content). */
export function anthropicUsage(r: {
  id?: string
  model?: string
  stop_reason?: string | null
  usage?: { input_tokens?: number; output_tokens?: number }
}): GenAiResponse {
  return {
    responseId: r.id,
    responseModel: r.model,
    inputTokens: r.usage?.input_tokens,
    outputTokens: r.usage?.output_tokens,
    finishReasons: r.stop_reason ? [r.stop_reason] : undefined,
  }
}

/** Counts and ids from an OpenAI chat completion (never its content). */
export function openaiUsage(r: {
  id?: string
  model?: string
  choices?: Array<{ finish_reason?: string | null }>
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
}): GenAiResponse {
  const reasons = (r.choices ?? []).map(c => c.finish_reason).filter((f): f is string => !!f)
  return {
    responseId: r.id,
    responseModel: r.model,
    inputTokens: r.usage?.prompt_tokens,
    outputTokens: r.usage?.completion_tokens,
    finishReasons: reasons.length ? reasons : undefined,
  }
}

/** Counts and ids from a Gemini response (never its content). */
export function geminiUsage(r: GeminiResponse): GenAiResponse {
  const reasons = (r.candidates ?? []).map(c => c.finishReason).filter((f): f is string => !!f)
  return {
    responseId: r.responseId,
    responseModel: r.modelVersion,
    inputTokens: r.usageMetadata?.promptTokenCount,
    outputTokens: r.usageMetadata?.candidatesTokenCount,
    finishReasons: reasons.length ? reasons : undefined,
  }
}

/**
 * Call configured AI provider to generate text.
 */
export async function callAI(
  ai: AISettings,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  if (ai.provider === 'anthropic') {
    const Anthropic = (await import('@anthropic-ai/sdk')).default
    const client = new Anthropic({ apiKey: ai.apiKey })
    const model = ai.model || 'claude-sonnet-4-6'
    const response = await traceGenAi(
      houston,
      { provider: 'anthropic', model, maxTokens: 32768, temperature: 0 },
      async () => {
        const stream = await client.messages.stream({
          model,
          max_tokens: 32768,
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        })
        return stream.finalMessage()
      },
      anthropicUsage
    )
    const textBlock = response.content.find((b: any) => b.type === 'text')
    if (!textBlock || textBlock.type !== 'text') throw new Error('No text response from AI')
    return extractCodeBlock(textBlock.text)
  }

  if (ai.provider === 'openai') {
    const OpenAI = (await import('openai')).default
    const client = new OpenAI({ apiKey: ai.apiKey, ...(ai.baseUrl && { baseURL: ai.baseUrl }) })
    const model = ai.model || 'gpt-4.1-mini'
    const response = await traceGenAi(
      houston,
      { provider: 'openai', model, maxTokens: 32768, temperature: 0 },
      () =>
        client.chat.completions.create({
          model,
          max_tokens: 32768,
          temperature: 0,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      openaiUsage
    )
    const text = response.choices[0]?.message?.content
    if (!text) throw new Error('No text response from AI')
    return extractCodeBlock(text)
  }

  if (ai.provider === 'google') {
    const model = ai.model || 'gemini-3.1-flash-lite-preview'
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${ai.apiKey}`
    const data = await traceGenAi(
      houston,
      { provider: 'gcp.gemini', model, maxTokens: 32768, temperature: 0 },
      async () => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            systemInstruction: { parts: [{ text: systemPrompt }] },
            generationConfig: { maxOutputTokens: 32768, temperature: 0 },
          }),
        })
        if (!response.ok) {
          const errText = await response.text()
          throw new Error(`Gemini API error (${response.status}): ${errText.substring(0, 200)}`)
        }
        return (await response.json()) as GeminiResponse
      },
      geminiUsage
    )
    const text = data.candidates?.[0]?.content?.parts
      ?.map((p: { text?: string }) => p.text)
      .join('\n')
    if (!text) throw new Error('No text response from AI')
    return extractCodeBlock(text)
  }

  throw new Error(`Unsupported AI provider: ${ai.provider}`)
}

/**
 * Extract code from markdown code blocks if present, otherwise return as-is.
 */
export function extractCodeBlock(text: string): string {
  const match = text.match(/```(?:typescript|ts|json)?\s*\n([\s\S]*?)```/)
  return match ? match[1].trim() : text.trim()
}
