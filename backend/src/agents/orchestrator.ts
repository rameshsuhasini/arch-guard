import * as dotenv from 'dotenv'
import { fetchRepoFiles, parseGitHubUrl, GitHubFile } from '../github'
import { extractZipFiles } from '../zipreader'
import { indexRepoFiles } from '../rag/supabase'
import { runSecurityAgent, SecurityResult } from './security'
import { runPerformanceAgent, PerformanceResult } from './performance'
import { runConsistencyAgent, ConsistencyResult } from './consistency'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const HEALTH_WEIGHT_SECURITY = 0.35
const HEALTH_WEIGHT_PERFORMANCE = 0.25
const HEALTH_WEIGHT_CONSISTENCY = 0.25
const HEALTH_WEIGHT_MAINTAINABILITY = 0.15
const MAX_FILES_AT_RISK = 10
const LARGE_FILE_LINE_THRESHOLD = 500
const VERY_LARGE_FILE_LINE_THRESHOLD = 1000
const LARGE_FILE_PENALTY = 3
const VERY_LARGE_FILE_PENALTY = 5
const NO_COMMENT_PENALTY = 1
const MIN_LINES_FOR_COMMENT_CHECK = 50
const AVG_LINES_WELL_SIZED_THRESHOLD = 200
const MIN_FILES_MODULAR_THRESHOLD = 5

// ── Types ────────────────────────────────────────────────────────────────────

export interface AnalysisIssue {
  file: string
  line?: string
  severity: 'critical' | 'major' | 'minor'
  title: string
  description: string
  fix: string
  effort: 'quick' | 'medium' | 'major'
  category: 'security' | 'performance' | 'consistency'
}

export interface CategoryResult {
  score: number
  passed: string[]
}

export interface AnalysisResult {
  repoUrl: string
  repoName: string
  totalFiles: number
  healthScore: number
  grade: string
  analyzedAt: string
  categories: {
    security: CategoryResult
    performance: CategoryResult
    consistency: CategoryResult & { patterns: string }
    maintainability: CategoryResult
  }
  issues: AnalysisIssue[]
  filesAtRisk: FileAtRisk[]
  summary: string
  issueCount: {
    critical: number
    major: number
    minor: number
    total: number
  }
}

export interface FileAtRisk {
  path: string
  issueCount: number
  severity: 'critical' | 'major' | 'minor'
}

export type StepCallback = (step: object) => Promise<void>

// ── Step Helper ──────────────────────────────────────────────────────────────

async function emitStep(
  callback: StepCallback,
  type: string,
  message: string,
  data?: Record<string, unknown>
): Promise<void> {
  await callback({ type, message, ...data })
}

// ── Health Score ─────────────────────────────────────────────────────────────

function calculateHealthScore(
  securityScore: number,
  performanceScore: number,
  consistencyScore: number,
  maintainabilityScore: number
): number {
  return Math.round(
    securityScore * HEALTH_WEIGHT_SECURITY +
    performanceScore * HEALTH_WEIGHT_PERFORMANCE +
    consistencyScore * HEALTH_WEIGHT_CONSISTENCY +
    maintainabilityScore * HEALTH_WEIGHT_MAINTAINABILITY
  )
}

function getHealthGrade(score: number): string {
  if (score >= 90) return 'Excellent'
  if (score >= 75) return 'Good'
  if (score >= 60) return 'Fair'
  if (score >= 40) return 'Poor'
  return 'Critical'
}

// ── Maintainability ──────────────────────────────────────────────────────────

function calculateMaintainability(files: GitHubFile[]): number {
  let score = 100

  for (const file of files) {
    const lineCount = file.content.split('\n').length

    if (lineCount > VERY_LARGE_FILE_LINE_THRESHOLD) score -= VERY_LARGE_FILE_PENALTY
    else if (lineCount > LARGE_FILE_LINE_THRESHOLD) score -= LARGE_FILE_PENALTY

    const hasComments =
      file.content.includes('//') ||
      file.content.includes('/*') ||
      file.content.includes('#')

    if (!hasComments && lineCount > MIN_LINES_FOR_COMMENT_CHECK) {
      score -= NO_COMMENT_PENALTY
    }
  }

  return Math.max(0, Math.min(100, score))
}

function getMaintainabilityPassed(files: GitHubFile[]): string[] {
  const passed: string[] = []

  const avgLines = files.reduce(
    (sum, f) => sum + f.content.split('\n').length, 0
  ) / files.length

  if (avgLines < AVG_LINES_WELL_SIZED_THRESHOLD) {
    passed.push('Files are well sized and focused')
  }
  if (files.length > MIN_FILES_MODULAR_THRESHOLD) {
    passed.push('Codebase is properly modularized')
  }

  const filesWithComments = files.filter(f =>
    f.content.includes('//') ||
    f.content.includes('/*') ||
    f.content.includes('#')
  ).length

  const commentCoverage = (filesWithComments / files.length) * 100
  if (commentCoverage > 70) {
    passed.push('Good code documentation coverage')
  }

  return passed
}

// ── Issues ───────────────────────────────────────────────────────────────────

function mergeIssues(
  securityResult: SecurityResult,
  performanceResult: PerformanceResult,
  consistencyResult: ConsistencyResult
): AnalysisIssue[] {
  const severityOrder: Record<string, number> = {
    critical: 0,
    major: 1,
    minor: 2
  }

  return [
    ...securityResult.issues.map(i => ({ ...i, category: 'security' as const })),
    ...performanceResult.issues.map(i => ({ ...i, category: 'performance' as const })),
    ...consistencyResult.issues.map(i => ({ ...i, category: 'consistency' as const }))
  ].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity])
}

function getIssueCounts(issues: AnalysisIssue[]): {
  critical: number
  major: number
  minor: number
  total: number
} {
  const critical = issues.filter(i => i.severity === 'critical').length
  const major = issues.filter(i => i.severity === 'major').length
  const minor = issues.filter(i => i.severity === 'minor').length

  return { critical, major, minor, total: critical + major + minor }
}

function getFilesAtRisk(issues: AnalysisIssue[]): FileAtRisk[] {
  const fileMap = new Map<string, {
    count: number
    hasCritical: boolean
    hasMajor: boolean
  }>()

  for (const issue of issues) {
    const existing = fileMap.get(issue.file) ?? {
      count: 0,
      hasCritical: false,
      hasMajor: false
    }

    existing.count++
    if (issue.severity === 'critical') existing.hasCritical = true
    if (issue.severity === 'major') existing.hasMajor = true
    fileMap.set(issue.file, existing)
  }

  return Array.from(fileMap.entries())
    .map(([path, data]) => ({
      path,
      issueCount: data.count,
      severity: (
        data.hasCritical ? 'critical' :
        data.hasMajor ? 'major' : 'minor'
      ) as FileAtRisk['severity']
    }))
    .sort((a, b) => b.issueCount - a.issueCount)
    .slice(0, MAX_FILES_AT_RISK)
}

// ── Summary ──────────────────────────────────────────────────────────────────

function buildSummary(
  grade: string,
  healthScore: number,
  issueCounts: ReturnType<typeof getIssueCounts>,
  security: SecurityResult,
  performance: PerformanceResult,
  consistency: ConsistencyResult
): string {
  return (
    `Overall health is ${grade} (${healthScore}/100). ` +
    `Found ${issueCounts.critical} critical, ${issueCounts.major} major ` +
    `and ${issueCounts.minor} minor issues across ${issueCounts.total} total findings. ` +
    `Security: ${security.score}/100 | ` +
    `Performance: ${performance.score}/100 | ` +
    `Consistency: ${consistency.score}/100.`
  )
}

// ── Result Builder ────────────────────────────────────────────────────────────

function buildAnalysisResult(
  repoUrl: string,
  repoName: string,
  files: GitHubFile[],
  securityResult: SecurityResult,
  performanceResult: PerformanceResult,
  consistencyResult: ConsistencyResult
): AnalysisResult {
  const maintainabilityScore = calculateMaintainability(files)
  const healthScore = calculateHealthScore(
    securityResult.score,
    performanceResult.score,
    consistencyResult.score,
    maintainabilityScore
  )
  const grade = getHealthGrade(healthScore)
  const issues = mergeIssues(securityResult, performanceResult, consistencyResult)
  const issueCounts = getIssueCounts(issues)
  const filesAtRisk = getFilesAtRisk(issues)
  const summary = buildSummary(
    grade, healthScore, issueCounts,
    securityResult, performanceResult, consistencyResult
  )

  return {
    repoUrl,
    repoName,
    totalFiles: files.length,
    healthScore,
    grade,
    analyzedAt: new Date().toISOString(),
    categories: {
      security: {
        score: securityResult.score,
        passed: securityResult.passed
      },
      performance: {
        score: performanceResult.score,
        passed: performanceResult.passed
      },
      consistency: {
        score: consistencyResult.score,
        passed: consistencyResult.passed,
        patterns: consistencyResult.patterns
      },
      maintainability: {
        score: maintainabilityScore,
        passed: getMaintainabilityPassed(files)
      }
    },
    issues,
    filesAtRisk,
    summary,
    issueCount: issueCounts
  }
}

// ── Core Analysis Pipeline ───────────────────────────────────────────────────

async function runAnalysisPipeline(
  repoId: string,
  repoName: string,
  files: GitHubFile[],
  onStep: StepCallback
): Promise<void> {
  // Index codebase for RAG chat
  await emitStep(onStep, 'progress', 'Indexing codebase for RAG...')
  await indexRepoFiles(repoId, files, async (msg) => {
    await emitStep(onStep, 'progress', msg)
  })

  // Run all three agents in parallel for speed
  await emitStep(onStep, 'progress', '🤖 Running analysis agents in parallel...')

  const [securityResult, performanceResult, consistencyResult] =
    await Promise.all([
      runSecurityAgent(files, async (msg) => {
        await emitStep(onStep, 'agent', msg, { agent: 'security' })
      }),
      runPerformanceAgent(files, async (msg) => {
        await emitStep(onStep, 'agent', msg, { agent: 'performance' })
      }),
      runConsistencyAgent(files, async (msg) => {
        await emitStep(onStep, 'agent', msg, { agent: 'consistency' })
      })
    ])

  await emitStep(onStep, 'progress', '✅ All agents complete — building report...')

  const result = buildAnalysisResult(
    repoId,
    repoName,
    files,
    securityResult,
    performanceResult,
    consistencyResult
  )

  await emitStep(onStep, 'result', '✅ Analysis complete', {
    result: result as unknown as Record<string, unknown>
  })
  await emitStep(onStep, 'done', 'ArchGuard analysis finished')
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function analyzeRepo(
  repoUrl: string,
  onStep: StepCallback
): Promise<void> {
  try {
    await emitStep(onStep, 'start', '🛡️ ArchGuard analysis started', { repoUrl })
    await emitStep(onStep, 'progress', 'Fetching repository files...')

    const files = await fetchRepoFiles(repoUrl, async (msg) => {
      await emitStep(onStep, 'progress', msg)
    })

    if (files.length === 0) {
      await emitStep(onStep, 'error', 'No analyzable files found in repository')
      return
    }

    await emitStep(onStep, 'progress', `✅ Fetched ${files.length} files`)

    const { fullName } = parseGitHubUrl(repoUrl)
    await runAnalysisPipeline(repoUrl, fullName, files, onStep)

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error occurred'
    console.error('Orchestrator — analyzeRepo failed:', message)
    await emitStep(onStep, 'error', `Analysis failed: ${message}`)
  }
}

export async function analyzeZip(
  zipBuffer: Buffer,
  onStep: StepCallback
): Promise<void> {
  try {
    await emitStep(onStep, 'start', '🛡️ ArchGuard ZIP analysis started')

    const files = await extractZipFiles(zipBuffer, async (msg) => {
      await emitStep(onStep, 'progress', msg)
    })

    if (files.length === 0) {
      await emitStep(onStep, 'error', 'No analyzable files found in ZIP')
      return
    }

    // Use timestamp-based ID for ZIP uploads since there's no repo URL
    const zipId = `zip-upload-${Date.now()}`
    await runAnalysisPipeline(zipId, zipId, files, onStep)

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error occurred'
    console.error('Orchestrator — analyzeZip failed:', message)
    await emitStep(onStep, 'error', `ZIP analysis failed: ${message}`)
  }
}