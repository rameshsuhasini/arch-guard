import JSZip from 'jszip'
import { GitHubFile } from './github'

// ── Constants ────────────────────────────────────────────────────────────────

const MAX_FILE_SIZE_BYTES = 100_000 // 100KB — matches GitHub fetcher limit
const PROGRESS_INTERVAL = 10       // Report progress every N files

const SUPPORTED_EXTENSIONS = new Set([
  '.ts', '.js', '.tsx', '.jsx',
  '.py', '.java', '.go', '.rb',
  '.cs', '.php', '.swift', '.kt',
  '.css', '.scss', '.html', '.json',
  '.md', '.yaml', '.yml', '.env.example'
])

const IGNORE_PATH_SEGMENTS = new Set([
  'node_modules', 'dist', 'build', '.git',
  'coverage', '.next', 'vendor', '__pycache__',
  'package-lock.json', 'yarn.lock', '.turbo',
  'out', 'tmp', 'temp', '.cache'
])

// ── Types ────────────────────────────────────────────────────────────────────

interface ZipExtractionStats {
  total: number
  processed: number
  skipped: number
  errors: number
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function getFileExtension(filePath: string): string {
  const lastDot = filePath.lastIndexOf('.')
  return lastDot === -1 ? '' : filePath.slice(lastDot)
}

function shouldIgnorePath(filePath: string): boolean {
  const segments = filePath.split('/')
  return segments.some(segment => IGNORE_PATH_SEGMENTS.has(segment))
}

function isSupportedZipEntry(filePath: string, entry: JSZip.JSZipObject): boolean {
  if (entry.dir) return false
  if (shouldIgnorePath(filePath)) return false

  const ext = getFileExtension(filePath)
  return SUPPORTED_EXTENSIONS.has(ext)
}

/**
 * Removes the top-level folder prefix added by GitHub/zip tools.
 * e.g. "my-project-main/src/app.ts" → "src/app.ts"
 * e.g. "src/app.ts" → "src/app.ts" (unchanged)
 */
function cleanZipPath(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean)
  if (parts.length <= 1) return filePath
  return parts.slice(1).join('/')
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function extractZipFiles(
  zipBuffer: Buffer,
  onProgress: (message: string) => void
): Promise<GitHubFile[]> {
  onProgress('Reading ZIP file...')

  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(zipBuffer)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Failed to read ZIP file — it may be corrupted: ${message}`)
  }

  const allEntries = Object.keys(zip.files)
  onProgress(`Found ${allEntries.length} items in ZIP`)

  const filesToProcess = allEntries.filter(
    path => isSupportedZipEntry(path, zip.files[path])
  )

  if (filesToProcess.length === 0) {
    onProgress('⚠️ No supported files found in ZIP')
    return []
  }

  onProgress(`Processing ${filesToProcess.length} relevant files...`)

  const files: GitHubFile[] = []
  const stats: ZipExtractionStats = {
    total: filesToProcess.length,
    processed: 0,
    skipped: 0,
    errors: 0
  }

  for (let i = 0; i < filesToProcess.length; i++) {
    const filePath = filesToProcess[i]

    try {
      const content = await zip.files[filePath].async('string')

      // Skip files exceeding size limit
      if (content.length > MAX_FILE_SIZE_BYTES) {
        stats.skipped++
        continue
      }

      const cleanPath = cleanZipPath(filePath)

      // Skip if path cleaning resulted in empty string
      if (!cleanPath) {
        stats.skipped++
        continue
      }

      files.push({
        path: cleanPath,
        content,
        size: content.length
      })

      stats.processed++

    } catch (error) {
      stats.errors++
      const message = error instanceof Error ? error.message : 'Unknown error'
      console.warn(`Skipping ZIP entry ${filePath}: ${message}`)
    }

    // Report progress at regular intervals and on last file
    if (i % PROGRESS_INTERVAL === 0 || i === filesToProcess.length - 1) {
      onProgress(`Processed ${i + 1}/${filesToProcess.length} files...`)
    }
  }

  // Report any issues encountered
  if (stats.skipped > 0) {
    onProgress(`⚠️ Skipped ${stats.skipped} files (too large or invalid path)`)
  }
  if (stats.errors > 0) {
    onProgress(`⚠️ Failed to read ${stats.errors} files`)
  }

  onProgress(
    `✅ Successfully extracted ${stats.processed}/${stats.total} files from ZIP`
  )

  return files
}
