import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import * as dotenv from 'dotenv'
import { analyzeRepo, analyzeZip, AnalysisResult } from './agents/orchestrator'
import { answerQuestion } from './rag/supabase'
import { rateLimiter } from 'hono-rate-limiter' 
dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT) || 3000
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAX_URL_LENGTH = 200
const MAX_QUESTION_LENGTH = 500
const MAX_ZIP_SIZE_BYTES = 50 * 1024 * 1024 // 50MB
const GITHUB_URL_PATTERN = /github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+/

// ── Types ────────────────────────────────────────────────────────────────────

interface CacheEntry {
  result: AnalysisResult
  cachedAt: number
}

interface SSEStep {
  type: string
  message: string
  [key: string]: unknown
}

// ── Cache ────────────────────────────────────────────────────────────────────

const analysisCache = new Map<string, CacheEntry>()

function getCachedResult(repoUrl: string): AnalysisResult | null {
  const entry = analysisCache.get(repoUrl)
  if (!entry) return null

  const isExpired = Date.now() - entry.cachedAt > CACHE_TTL_MS
  if (isExpired) {
    analysisCache.delete(repoUrl)
    return null
  }

  return entry.result
}

function setCachedResult(repoUrl: string, result: AnalysisResult): void {
  analysisCache.set(repoUrl, {
    result,
    cachedAt: Date.now()
  })
}

// ── SSE Helpers ──────────────────────────────────────────────────────────────

function createSSEStream(): {
  readable: ReadableStream
  sendStep: (step: SSEStep) => Promise<void>
  close: () => Promise<void>
} {
  const { readable, writable } = new TransformStream()
  const writer = writable.getWriter()
  const encoder = new TextEncoder()

  const sendStep = async (step: SSEStep): Promise<void> => {
    await writer.write(
      encoder.encode(`data: ${JSON.stringify(step)}\n\n`)
    )
  }

  const close = async (): Promise<void> => {
    await writer.close()
  }

  return { readable, sendStep, close }
}

function createSSEResponse(readable: ReadableStream): Response {
  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    }
  })
}

// ── Validation Helpers ───────────────────────────────────────────────────────

function validateGitHubUrl(url: string): string | null {
  if (!url || !url.trim()) return 'GitHub URL is required'
  if (url.length > MAX_URL_LENGTH) return `URL too long — maximum ${MAX_URL_LENGTH} characters`
  if (!url.includes('github.com')) return 'Only GitHub URLs are supported'
  if (!GITHUB_URL_PATTERN.test(url)) {
    return 'Invalid GitHub URL — use format: https://github.com/owner/repo'
  }
  return null
}

function validateQuestion(question: string): string | null {
  if (!question || !question.trim()) return 'Question cannot be empty'
  if (question.length > MAX_QUESTION_LENGTH) {
    return `Question too long — maximum ${MAX_QUESTION_LENGTH} characters`
  }
  return null
}

function validateZipFile(file: File): string | null {
  if (!file) return 'ZIP file is required'
  if (!file.name.endsWith('.zip')) return 'Only ZIP files are supported'
  if (file.size > MAX_ZIP_SIZE_BYTES) return 'File too large — maximum 50MB'
  return null
}

// ── App ──────────────────────────────────────────────────────────────────────

const app = new Hono()

app.use('/*', cors())

// ── Rate Limiting ─────────────────────────────────────────────────────────────

const analysisLimiter = rateLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour window
  limit: 5,                  // 5 analyses per IP per hour
  standardHeaders: 'draft-6',
  keyGenerator: (c) => c.req.header('x-forwarded-for') ?? 'unknown'
})

const chatLimiter = rateLimiter({
  windowMs: 60 * 1000, // 1 minute window
  limit: 20,           // 20 chat messages per IP per minute
  standardHeaders: 'draft-6',
  keyGenerator: (c) => c.req.header('x-forwarded-for') ?? 'unknown'
})

// ── Health Check ─────────────────────────────────────────────────────────────

app.get('/', (c) => c.json({
  status: 'ArchGuard API running',
  version: '1.0.0',
  timestamp: new Date().toISOString()
}))

// ── Analyze GitHub Repo ──────────────────────────────────────────────────────

app.get('/api/analyze', analysisLimiter, async (c) => {
  const repoUrl = c.req.query('repo') ?? ''

  const validationError = validateGitHubUrl(repoUrl)
  if (validationError) {
    return c.json({ error: validationError }, 400)
  }

  const { readable, sendStep, close } = createSSEStream()

  const runAnalysis = async (): Promise<void> => {
    try {
      // Check cache first — avoid re-analyzing same repo
      const cached = getCachedResult(repoUrl)
      if (cached) {
        await sendStep({
          type: 'cached',
          message: '⚡ Returning cached analysis — analyzed within last 24 hours'
        })
        await sendStep({ type: 'result', message: '✅ Analysis complete', result: cached })
        await sendStep({ type: 'done', message: 'ArchGuard analysis finished' })
        return
      }

      await analyzeRepo(repoUrl, async (step) => {
        const typedStep = step as SSEStep

        // Cache the result when analysis completes
        if (typedStep.type === 'result' && typedStep.result) {
          setCachedResult(repoUrl, typedStep.result as AnalysisResult)
        }

        await sendStep(typedStep)
      })

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected error occurred'
      await sendStep({ type: 'error', message: `Analysis failed: ${message}` })
    } finally {
      await close()
    }
  }

  runAnalysis()

  return createSSEResponse(readable)
})

// ── Analyze ZIP File ─────────────────────────────────────────────────────────

app.post('/api/analyze-zip', analysisLimiter, async (c) => {
  const body = await c.req.parseBody()
  const file = body['file'] as File

  const validationError = validateZipFile(file)
  if (validationError) {
    return c.json({ error: validationError }, 400)
  }

  const { readable, sendStep, close } = createSSEStream()

  const runAnalysis = async (): Promise<void> => {
    try {
      const arrayBuffer = await file.arrayBuffer()
      const zipBuffer = Buffer.from(arrayBuffer)

      await analyzeZip(zipBuffer, async (step) => {
        await sendStep(step as SSEStep)
      })

    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected error occurred'
      await sendStep({ type: 'error', message: `ZIP analysis failed: ${message}` })
    } finally {
      await close()
    }
  }

  runAnalysis()

  return createSSEResponse(readable)
})

// ── RAG Chat ─────────────────────────────────────────────────────────────────

app.post('/api/chat', chatLimiter, async (c) => {
  let body: { question?: string; repoUrl?: string }

  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const { question = '', repoUrl = '' } = body

  const questionError = validateQuestion(question)
  if (questionError) return c.json({ error: questionError }, 400)

  const urlError = validateGitHubUrl(repoUrl)
  if (urlError) return c.json({ error: urlError }, 400)

  try {
    const answer = await answerQuestion(question, repoUrl)
    return c.json({ answer, question, repoUrl })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to generate answer'
    return c.json({ error: message }, 500)
  }
})

// ── Cache Management ─────────────────────────────────────────────────────────

app.delete('/api/cache', (c) => {
  const repoUrl = c.req.query('repo')

  if (repoUrl) {
    analysisCache.delete(repoUrl)
    return c.json({ message: `Cache cleared for ${repoUrl}` })
  }

  analysisCache.clear()
  return c.json({ message: 'All cache cleared' })
})

app.get('/api/cache', (c) => {
  const entries = Array.from(analysisCache.entries()).map(([url, entry]) => ({
    repoUrl: url,
    cachedAt: new Date(entry.cachedAt).toISOString(),
    expiresAt: new Date(entry.cachedAt + CACHE_TTL_MS).toISOString()
  }))

  return c.json({ count: entries.length, entries })
})

// ── Server ───────────────────────────────────────────────────────────────────

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`🛡️  ArchGuard API running on http://localhost:${PORT}`)
  console.log(`📦  Cache TTL: 24 hours`)
  console.log(`🌍  Environment: ${process.env.NODE_ENV ?? 'development'}`)
})