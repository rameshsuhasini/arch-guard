import * as dotenv from 'dotenv'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const GITHUB_API_BASE = 'https://api.github.com'
const GITHUB_API_VERSION = 'application/vnd.github.v3+json'
const USER_AGENT = 'ArchGuard/1.0'
const FILE_FETCH_BATCH_SIZE = 10
const FILE_FETCH_BATCH_DELAY_MS = 200
const MAX_FILE_SIZE_BYTES = 100_000 // 100KB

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

// ── Validation ────────────────────────────────────────────────────────────────

if (!process.env.GITHUB_TOKEN) {
  throw new Error('GITHUB_TOKEN environment variable is required')
}

const GITHUB_TOKEN = process.env.GITHUB_TOKEN

// ── Types ────────────────────────────────────────────────────────────────────

export interface GitHubFile {
  path: string
  content: string
  size: number
}

export interface RepoInfo {
  owner: string
  repo: string
  fullName: string
}

interface GitHubTreeItem {
  path: string
  type: 'blob' | 'tree'
  size: number
  url: string
  sha: string
}

interface GitHubTreeResponse {
  tree: GitHubTreeItem[]
  truncated: boolean
}

interface GitHubBlobResponse {
  content: string
  encoding: 'base64' | 'utf-8'
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function getGitHubHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: GITHUB_API_VERSION,
    'User-Agent': USER_AGENT
  }
}

function getFileExtension(filePath: string): string {
  const lastDot = filePath.lastIndexOf('.')
  return lastDot === -1 ? '' : filePath.slice(lastDot)
}

function shouldIgnorePath(filePath: string): boolean {
  const segments = filePath.split('/')
  return segments.some(segment => IGNORE_PATH_SEGMENTS.has(segment))
}

function isSupportedFile(item: GitHubTreeItem): boolean {
  if (item.type !== 'blob') return false
  if (shouldIgnorePath(item.path)) return false
  if (item.size > MAX_FILE_SIZE_BYTES) return false

  const ext = getFileExtension(item.path)
  return SUPPORTED_EXTENSIONS.has(ext)
}

function decodeFileContent(
  encodedContent: string,
  encoding: string
): string {
  if (encoding === 'base64') {
    return Buffer.from(
      encodedContent.replace(/\n/g, ''),
      'base64'
    ).toString('utf-8')
  }
  return encodedContent
}

async function fetchWithAuth(url: string): Promise<Response> {
  const response = await fetch(url, { headers: getGitHubHeaders() })

  if (response.status === 401) {
    throw new Error('GitHub authentication failed — check your GITHUB_TOKEN')
  }
  if (response.status === 403) {
    throw new Error('GitHub API rate limit exceeded — try again later')
  }
  if (response.status === 404) {
    throw new Error('Repository not found — check the URL and ensure it is public')
  }
  if (!response.ok) {
    throw new Error(`GitHub API error: ${response.status} ${response.statusText}`)
  }

  return response
}

async function fetchFileContent(item: GitHubTreeItem): Promise<GitHubFile | null> {
  try {
    const response = await fetchWithAuth(item.url)
    const data = await response.json() as GitHubBlobResponse
    const content = decodeFileContent(data.content, data.encoding)

    return {
      path: item.path,
      content,
      size: item.size
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    console.warn(`Skipping file ${item.path}: ${message}`)
    return null
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export function parseGitHubUrl(url: string): RepoInfo {
  const cleaned = url
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')

  const parts = cleaned.split('/').filter(Boolean)

  if (parts.length < 2) {
    throw new Error(`Invalid GitHub URL: ${url}`)
  }

  const owner = parts[0]
  const repo = parts[1]

  return { owner, repo, fullName: `${owner}/${repo}` }
}

export async function fetchRepoFiles(
  repoUrl: string,
  onProgress: (message: string) => void
): Promise<GitHubFile[]> {
  const { owner, repo } = parseGitHubUrl(repoUrl)

  onProgress(`Connecting to GitHub: ${owner}/${repo}`)

  // Fetch complete file tree in one API call
  const treeUrl = `${GITHUB_API_BASE}/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`
  const treeResponse = await fetchWithAuth(treeUrl)
  const tree = await treeResponse.json() as GitHubTreeResponse

  if (tree.truncated) {
    onProgress('⚠️ Repository is large — tree was truncated. Analyzing available files.')
  }

  onProgress(`Found ${tree.tree.length} items in repository`)

  const filesToFetch = tree.tree.filter(isSupportedFile)

  if (filesToFetch.length === 0) {
    onProgress('⚠️ No supported files found in repository')
    return []
  }

  onProgress(`Fetching ${filesToFetch.length} relevant files...`)

  const files: GitHubFile[] = []

  // Fetch in batches to respect GitHub rate limits
  for (let i = 0; i < filesToFetch.length; i += FILE_FETCH_BATCH_SIZE) {
    const batch = filesToFetch.slice(i, i + FILE_FETCH_BATCH_SIZE)

    const batchResults = await Promise.all(
      batch.map(item => fetchFileContent(item))
    )

    const successfulFiles = batchResults.filter(
      (f): f is GitHubFile => f !== null
    )
    files.push(...successfulFiles)

    const fetched = Math.min(i + FILE_FETCH_BATCH_SIZE, filesToFetch.length)
    onProgress(`Fetched ${fetched}/${filesToFetch.length} files...`)

    if (i + FILE_FETCH_BATCH_SIZE < filesToFetch.length) {
      await new Promise(resolve => setTimeout(resolve, FILE_FETCH_BATCH_DELAY_MS))
    }
  }

  onProgress(`✅ Successfully loaded ${files.length}/${filesToFetch.length} files from ${owner}/${repo}`)
  return files
}