import Anthropic from '@anthropic-ai/sdk'
import * as dotenv from 'dotenv'
import { GitHubFile } from '../github'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const MODEL = 'claude-haiku-4-5-20251001'
const MAX_TOKENS = 2048
const PATTERN_MAX_TOKENS = 1024
const BATCH_SIZE = 5
const MAX_FILES = 50
const MAX_FILE_CHARS = 2000
const PATTERN_SAMPLE_FILES = 10
const PATTERN_SAMPLE_CHARS = 1000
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

export interface ConsistencyIssue {
  file: string
  line?: string
  severity: 'critical' | 'major' | 'minor'
  title: string
  description: string
  fix: string
  effort: 'quick' | 'medium' | 'major'
}

export interface ConsistencyResult {
  score: number
  issues: ConsistencyIssue[]
  passed: string[]
  patterns: string // expose discovered patterns for dashboard display
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildBatchContent(files: GitHubFile[]): string {
  return files
    .map(f => `=== FILE: ${f.path} ===\n${f.content.slice(0, MAX_FILE_CHARS)}`)
    .join('\n\n')
}

function parseAgentResponse(text: string): ConsistencyIssue[] {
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

function buildPassedChecks(issues: ConsistencyIssue[]): string[] {
  const passed: string[] = []
  const titles = issues.map(i => i.title.toLowerCase())

  const criticalCount = issues.filter(i => i.severity === 'critical').length
  const majorCount = issues.filter(i => i.severity === 'major').length

  if (criticalCount === 0 && majorCount === 0) {
    passed.push('No major consistency violations found')
  }
  if (!titles.some(t => t.includes('naming') || t.includes('convention'))) {
    passed.push('Naming conventions are consistent throughout')
  }
  if (!titles.some(t => t.includes('async') || t.includes('promise') || t.includes('callback'))) {
    passed.push('Async patterns are consistent throughout')
  }
  if (!titles.some(t => t.includes('import') || t.includes('unused'))) {
    passed.push('No unused imports detected')
  }
  if (!titles.some(t => t.includes('dead code') || t.includes('unreachable'))) {
    passed.push('No dead code detected')
  }
  if (!titles.some(t => t.includes('error handling') || t.includes('error handler'))) {
    passed.push('Error handling is consistent throughout')
  }

  return passed
}

// ── Pattern Discovery ────────────────────────────────────────────────────────

async function discoverCodebasePatterns(
  files: GitHubFile[],
  onProgress: (message: string) => void
): Promise<string> {
  onProgress('📐 Sampling codebase to discover patterns...')

  const sampleFiles = files.slice(0, PATTERN_SAMPLE_FILES)
  const sampleContent = sampleFiles
    .map(f => `=== FILE: ${f.path} ===\n${f.content.slice(0, PATTERN_SAMPLE_CHARS)}`)
    .join('\n\n')

  try {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: PATTERN_MAX_TOKENS,
      system: `You are a senior code quality expert analyzing coding patterns.
Analyze the provided code samples and identify the dominant patterns used.

Cover: naming conventions (camelCase/PascalCase/snake_case), 
import style, async patterns (callbacks/promises/async-await),
error handling approach, component/module structure, 
state management patterns, file organization.

Be specific and concise — maximum 200 words.
This will be used as context to find inconsistencies in the rest of the codebase.`,
      messages: [{
        role: 'user',
        content: `Identify the dominant coding patterns in this codebase:\n\n${sampleContent}`
      }]
    })

    const patterns = response.content[0]?.type === 'text'
      ? response.content[0].text.trim()
      : ''

    onProgress('📐 Patterns identified — scanning for inconsistencies...')
    return patterns

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    console.error('Pattern discovery failed:', message)
    onProgress('📐 Pattern discovery failed — proceeding with general analysis...')
    return 'No specific patterns identified — apply general best practices.'
  }
}

// ── Batch Analysis ───────────────────────────────────────────────────────────

async function analyzeBatch(
  batch: GitHubFile[],
  batchIndex: number,
  totalFiles: number,
  patterns: string
): Promise<ConsistencyIssue[]> {
  const batchContent = buildBatchContent(batch)
  const startFile = batchIndex + 1
  const endFile = Math.min(batchIndex + BATCH_SIZE, totalFiles)

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: `You are a senior code consistency expert performing a thorough consistency audit.

This codebase follows these established patterns:
${patterns}

Analyze the provided files and identify deviations from these patterns.

For each issue found return a JSON object with these exact fields:
- file: string (exact file path from the === FILE: header)
- severity: "critical" | "major" | "minor"
- title: string (concise issue title)
- description: string (clear explanation of the inconsistency and its impact)
- fix: string (specific actionable fix with code example if possible)
- effort: "quick" | "medium" | "major"

Focus on: naming convention violations, mixed async patterns,
inconsistent error handling, dead code, unused imports,
inconsistent component structure, mixed state management,
style violations that deviate from the established codebase patterns.

Return ONLY a valid JSON array. No markdown, no explanation, no preamble.
If no issues are found return an empty array: []`,
    messages: [{
      role: 'user',
      content: `Check files ${startFile}-${endFile} for consistency issues:\n\n${batchContent}\n\nReturn JSON array only.`
    }]
  })

  const text = response.content[0]?.type === 'text'
    ? response.content[0].text.trim()
    : '[]'

  return parseAgentResponse(text)
}

// ── Main Agent ────────────────────────────────────────────────────────────────

export async function runConsistencyAgent(
  files: GitHubFile[],
  onProgress: (message: string) => void
): Promise<ConsistencyResult> {
  onProgress('📐 Consistency agent starting analysis...')

  const issues: ConsistencyIssue[] = []
  const filesToAnalyze = files.slice(0, MAX_FILES)
  const totalBatches = Math.ceil(filesToAnalyze.length / BATCH_SIZE)

  // Step 1 — Discover codebase patterns before scanning
  const patterns = await discoverCodebasePatterns(files, onProgress)

  // Step 2 — Scan all files against discovered patterns
  for (let i = 0; i < filesToAnalyze.length; i += BATCH_SIZE) {
    const batch = filesToAnalyze.slice(i, i + BATCH_SIZE)
    const batchNumber = Math.floor(i / BATCH_SIZE) + 1
    const startFile = i + 1
    const endFile = Math.min(i + BATCH_SIZE, filesToAnalyze.length)

    onProgress(
      `📐 Consistency scan — batch ${batchNumber}/${totalBatches} (files ${startFile}-${endFile})`
    )

    try {
      const batchIssues = await analyzeBatch(batch, i, filesToAnalyze.length, patterns)
      issues.push(...batchIssues)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      console.error(`Consistency agent — batch ${batchNumber} failed:`, message)
    }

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
    `📐 Consistency scan complete — Score: ${score}/100 | ` +
    `Critical: ${criticalCount} | Major: ${majorCount} | Minor: ${minorCount}`
  )

  return { score, issues, passed, patterns }
}