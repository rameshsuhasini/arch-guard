import Anthropic from '@anthropic-ai/sdk'
import * as dotenv from 'dotenv'
import { GitHubFile } from '../github'
dotenv.config()

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY
})

export interface PerformanceIssue {
  file: string
  line?: string
  severity: 'critical' | 'major' | 'minor'
  title: string
  description: string
  fix: string
  effort: 'quick' | 'medium' | 'major'
}

export interface PerformanceResult {
  score: number
  issues: PerformanceIssue[]
  passed: string[]
}

export async function runPerformanceAgent(
  files: GitHubFile[],
  onProgress: (message: string) => void
): Promise<PerformanceResult> {
  onProgress('⚡ Performance agent starting analysis...')

  const issues: PerformanceIssue[] = []
  const passed: string[] = []

  const BATCH_SIZE = 5
  const filesToAnalyze = files.slice(0, 50)

  for (let i = 0; i < filesToAnalyze.length; i += BATCH_SIZE) {
    const batch = filesToAnalyze.slice(i, i + BATCH_SIZE)

    const batchContent = batch
      .map(f => `=== FILE: ${f.path} ===\n${f.content.slice(0, 2000)}`)
      .join('\n\n')

    onProgress(`⚡ Scanning files ${i + 1}-${Math.min(i + BATCH_SIZE, filesToAnalyze.length)} for performance issues...`)

    try {
      const response = await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 2048,
        system: `You are a performance engineering expert analyzing code.
Look for: memory leaks, blocking operations, inefficient loops, 
N+1 queries, large bundle imports, missing lazy loading,
unoptimized algorithms, unnecessary re-renders, missing caching.
Return a JSON array of performance issues found.
Each issue must have: file, severity (critical/major/minor), title, description, fix, effort (quick/medium/major).
If no issues found return empty array.
Return ONLY valid JSON array, no other text.`,
        messages: [{
          role: 'user',
          content: `Analyze these files for performance issues:\n\n${batchContent}\n\nReturn JSON array of issues found.`
        }]
      })

      const text = response.content[0].type === 'text'
        ? response.content[0].text.trim()
        : '[]'

      const cleaned = text.replace(/```json|```/g, '').trim()
      const batchIssues = JSON.parse(cleaned) as PerformanceIssue[]

      if (Array.isArray(batchIssues)) {
        issues.push(...batchIssues)
      }

    } catch (error) {
      console.error('Performance batch error:', error)
    }

    await new Promise(resolve => setTimeout(resolve, 300))
  }

  // Calculate score
  const criticalCount = issues.filter(i => i.severity === 'critical').length
  const majorCount = issues.filter(i => i.severity === 'major').length
  const minorCount = issues.filter(i => i.severity === 'minor').length

const score = Math.max(20, 100
  - (criticalCount * 10)
  - (majorCount * 4)
  - (minorCount * 1)
)

  if (criticalCount === 0 && majorCount === 0) {
    passed.push('No critical performance bottlenecks found')
  }
  if (!issues.some(i => i.title.toLowerCase().includes('memory'))) {
    passed.push('No memory leak patterns detected')
  }
  if (!issues.some(i => i.title.toLowerCase().includes('loop'))) {
    passed.push('No inefficient loop patterns detected')
  }
  if (!issues.some(i => i.title.toLowerCase().includes('n+1'))) {
    passed.push('No N+1 query patterns detected')
  }

  onProgress(`⚡ Performance scan complete — Score: ${score}/100, Issues: ${issues.length}`)

  return { score, issues, passed }
}