import Anthropic from '@anthropic-ai/sdk'
import * as dotenv from 'dotenv'
import { GitHubFile } from '../github'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const MODEL = 'claude-haiku-4-5-20251001'
const MAX_TOKENS = 2048
const BATCH_SIZE = 5
const MAX_FILES = 50
const MAX_FILE_CHARS = 2000
const BATCH_DELAY_MS = 300
const SCORE_PENALTY_CRITICAL = 10
const SCORE_PENALTY_MAJOR = 4
const SCORE_PENALTY_MINOR = 1
const SCORE_FLOOR = 20

// ── Anthropic Client ─────────────────────────────────────────────────────────

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY
})

// ── Types ────────────────────────────────────────────────────────────────────

export interface SecurityIssue {
  file: string
  line?: string
  severity: 'critical' | 'major' | 'minor'
  title: string
  description: string
  fix: string
  effort: 'quick' | 'medium' | 'major'
}

export interface SecurityResult {
  score: number
  issues: SecurityIssue[]
  passed: string[]
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildBatchContent(files: GitHubFile[]): string {
  return files
    .map(f => `=== FILE: ${f.path} ===\n${f.content.slice(0, MAX_FILE_CHARS)}`)
    .join('\n\n')
}

function parseAgentResponse(text: string): SecurityIssue[] {
  try {
    const cleaned = text
      .replace(/```json/g, '')
      .replace(/```/g, '')
      .trim()

    const parsed = JSON.parse(cleaned)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function calculateScore(
  criticalCount: number,
  majorCount: number,
  minorCount: number
): number {
  return Math.max(
    SCORE_FLOOR,
    100
      - criticalCount * SCORE_PENALTY_CRITICAL
      - majorCount * SCORE_PENALTY_MAJOR
      - minorCount * SCORE_PENALTY_MINOR
  )
}

function buildPassedChecks(issues: SecurityIssue[]): string[] {
  const passed: string[] = []
  const titles = issues.map(i => i.title.toLowerCase())

  const criticalCount = issues.filter(i => i.severity === 'critical').length
  const majorCount = issues.filter(i => i.severity === 'major').length

  if (criticalCount === 0 && majorCount === 0) {
    passed.push('No critical or major security vulnerabilities found')
  }
  if (!titles.some(t => t.includes('secret') || t.includes('api key'))) {
    passed.push('No exposed secrets or API keys detected')
  }
  if (!titles.some(t => t.includes('injection'))) {
    passed.push('No injection vulnerabilities detected')
  }
  if (!titles.some(t => t.includes('cors'))) {
    passed.push('No CORS misconfiguration detected')
  }
  if (!titles.some(t => t.includes('auth'))) {
    passed.push('No authentication vulnerabilities detected')
  }

  return passed
}

async function analyzeBatch(
  batch: GitHubFile[],
  batchIndex: number,
  totalFiles: number
): Promise<SecurityIssue[]> {
  const batchContent = buildBatchContent(batch)
  const startFile = batchIndex + 1
  const endFile = Math.min(batchIndex + BATCH_SIZE, totalFiles)

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: `You are a senior security engineer performing a thorough code security audit.
Analyze the provided code files and identify security vulnerabilities.

For each issue found return a JSON object with these exact fields:
- file: string (exact file path from the === FILE: header)
- severity: "critical" | "major" | "minor"
- title: string (concise issue title)
- description: string (clear explanation of the vulnerability and its impact)
- fix: string (specific actionable fix with code example if possible)
- effort: "quick" | "medium" | "major"

Focus on: exposed secrets, injection risks, authentication flaws, 
insecure dependencies, missing validation, CORS issues, XSS vulnerabilities.

Return ONLY a valid JSON array. No markdown, no explanation, no preamble.
If no issues are found return an empty array: []`,
    messages: [{
      role: 'user',
      content: `Analyze files ${startFile}-${endFile} for security vulnerabilities:\n\n${batchContent}\n\nReturn JSON array only.`
    }]
  })

  const text = response.content[0]?.type === 'text'
    ? response.content[0].text.trim()
    : '[]'

  return parseAgentResponse(text)
}

// ── Main Agent ────────────────────────────────────────────────────────────────

export async function runSecurityAgent(
  files: GitHubFile[],
  onProgress: (message: string) => void
): Promise<SecurityResult> {
  onProgress('🔒 Security agent starting analysis...')

  const issues: SecurityIssue[] = []
  const filesToAnalyze = files.slice(0, MAX_FILES)
  const totalBatches = Math.ceil(filesToAnalyze.length / BATCH_SIZE)

  for (let i = 0; i < filesToAnalyze.length; i += BATCH_SIZE) {
    const batch = filesToAnalyze.slice(i, i + BATCH_SIZE)
    const batchNumber = Math.floor(i / BATCH_SIZE) + 1
    const startFile = i + 1
    const endFile = Math.min(i + BATCH_SIZE, filesToAnalyze.length)

    onProgress(
      `🔒 Security scan — batch ${batchNumber}/${totalBatches} (files ${startFile}-${endFile})`
    )

    try {
      const batchIssues = await analyzeBatch(batch, i, filesToAnalyze.length)
      issues.push(...batchIssues)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      console.error(`Security agent — batch ${batchNumber} failed:`, message)
      // Continue with remaining batches even if one fails
    }

    // Respect API rate limits between batches
    if (i + BATCH_SIZE < filesToAnalyze.length) {
      await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS))
    }
  }

  const criticalCount = issues.filter(i => i.severity === 'critical').length
  const majorCount = issues.filter(i => i.severity === 'major').length
  const minorCount = issues.filter(i => i.severity === 'minor').length

  const score = calculateScore(criticalCount, majorCount, minorCount)
  const passed = buildPassedChecks(issues)

  onProgress(
    `🔒 Security scan complete — Score: ${score}/100 | ` +
    `Critical: ${criticalCount} | Major: ${majorCount} | Minor: ${minorCount}`
  )

  return { score, issues, passed }
}