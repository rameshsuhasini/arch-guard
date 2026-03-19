import * as VoyageAI from 'voyageai'
import * as dotenv from 'dotenv'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const EMBEDDING_MODEL = 'voyage-code-3'
const CHUNK_SIZE_LINES = 500
const CHUNK_OVERLAP_LINES = 50
const EMBEDDING_BATCH_SIZE = 10
const EMBEDDING_BATCH_DELAY_MS = 1000  // 1 second — safe for standard rate limits
const MIN_CHUNK_LINES = 3              // Skip chunks with fewer than 3 lines

// ── Voyage Client ─────────────────────────────────────────────────────────────

if (!process.env.VOYAGE_API_KEY) {
  throw new Error('VOYAGE_API_KEY environment variable is required')
}

const voyage = new VoyageAI.VoyageAIClient({
  apiKey: process.env.VOYAGE_API_KEY
})

// ── Types ────────────────────────────────────────────────────────────────────

export interface CodeChunk {
  filePath: string
  chunk: string
  index: number
  lineStart: number
  lineEnd: number
}

// ── Chunking ─────────────────────────────────────────────────────────────────

export function chunkCode(
  filePath: string,
  content: string,
  chunkSize: number = CHUNK_SIZE_LINES
): CodeChunk[] {
  const lines = content.split('\n')
  const chunks: CodeChunk[] = []

  let currentLines: string[] = []
  let chunkIndex = 0
  let lineStart = 0

  for (let i = 0; i < lines.length; i++) {
    currentLines.push(lines[i])

    if (currentLines.length >= chunkSize) {
      // Only store chunks with meaningful content
      if (currentLines.filter(l => l.trim()).length >= MIN_CHUNK_LINES) {
        chunks.push({
          filePath,
          chunk: `File: ${filePath}\nLines: ${lineStart + 1}-${i + 1}\n\n${currentLines.join('\n')}`,
          index: chunkIndex,
          lineStart,
          lineEnd: i
        })
      }

      // Overlap: carry last N lines into next chunk for continuity
      currentLines = currentLines.slice(-CHUNK_OVERLAP_LINES)
      lineStart = i - CHUNK_OVERLAP_LINES + 1
      chunkIndex++
    }
  }

  // Push remaining lines as final chunk
  if (currentLines.filter(l => l.trim()).length >= MIN_CHUNK_LINES) {
    chunks.push({
      filePath,
      chunk: `File: ${filePath}\nLines: ${lineStart + 1}-${lines.length}\n\n${currentLines.join('\n')}`,
      index: chunkIndex,
      lineStart,
      lineEnd: lines.length - 1
    })
  }

  return chunks
}

// ── Embedding Generation ──────────────────────────────────────────────────────

export async function generateEmbedding(text: string): Promise<number[]> {
  if (!text || !text.trim()) {
    throw new Error('Cannot generate embedding for empty text')
  }

  const response = await voyage.embed({
    model: EMBEDDING_MODEL,
    input: text
  })

  const embedding = response.data?.[0]?.embedding
  if (!embedding || !Array.isArray(embedding)) {
    throw new Error('Voyage API returned invalid embedding response')
  }

  return embedding
}

export async function generateEmbeddingsBatch(
  texts: string[],
  onProgress?: (current: number, total: number) => void
): Promise<number[][]> {
  if (texts.length === 0) return []

  const embeddings: number[][] = []

  for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE)
    const batchNumber = Math.floor(i / EMBEDDING_BATCH_SIZE) + 1
    const totalBatches = Math.ceil(texts.length / EMBEDDING_BATCH_SIZE)

    try {
      const batchEmbeddings = await Promise.all(
        batch.map(text => generateEmbedding(text))
      )
      embeddings.push(...batchEmbeddings)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(
        `Embedding batch ${batchNumber}/${totalBatches} failed: ${message}`
      )
    }

    if (onProgress) {
      onProgress(Math.min(i + EMBEDDING_BATCH_SIZE, texts.length), texts.length)
    }

    // Respect rate limits between batches — skip delay on last batch
    if (i + EMBEDDING_BATCH_SIZE < texts.length) {
      await new Promise(resolve => setTimeout(resolve, EMBEDDING_BATCH_DELAY_MS))
    }
  }

  return embeddings
}