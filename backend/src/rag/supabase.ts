import { createClient, SupabaseClient } from '@supabase/supabase-js'
import Anthropic from '@anthropic-ai/sdk'
import * as dotenv from 'dotenv'
import { GitHubFile } from '../github'
import { chunkCode, generateEmbedding, generateEmbeddingsBatch, CodeChunk } from './embeddings'

dotenv.config()

// ── Constants ────────────────────────────────────────────────────────────────

const MODEL = 'claude-haiku-4-5-20251001'
const RAG_MAX_TOKENS = 1024
const RAG_MATCH_COUNT = 5
const RAG_MATCH_THRESHOLD = 0.5
const SUPABASE_INSERT_BATCH_SIZE = 50
const EMBEDDING_PROGRESS_INTERVAL = 20
const TABLE_NAME = 'code_chunks'

// ── Client Initialization ─────────────────────────────────────────────────────

if (!process.env.SUPABASE_URL) {
  throw new Error('SUPABASE_URL environment variable is required')
}
if (!process.env.SUPABASE_SERVICE_KEY) {
  throw new Error('SUPABASE_SERVICE_KEY environment variable is required')
}
if (!process.env.ANTHROPIC_API_KEY) {
  throw new Error('ANTHROPIC_API_KEY environment variable is required')
}

const supabase: SupabaseClient = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
)

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY
})

// ── Types ────────────────────────────────────────────────────────────────────

interface SupabaseChunkRow {
  repo_url: string
  file_path: string
  content: string
  embedding: number[]
}

interface MatchedChunk {
  id: string
  file_path: string
  content: string
  similarity: number
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildChunkRows(
  repoUrl: string,
  chunks: CodeChunk[],
  embeddings: number[][]
): SupabaseChunkRow[] {
  return chunks.map((chunk, idx) => ({
    repo_url: repoUrl,
    file_path: chunk.filePath,
    content: chunk.chunk,
    embedding: embeddings[idx]
  }))
}

async function deleteExistingChunks(repoUrl: string): Promise<void> {
  const { error } = await supabase
    .from(TABLE_NAME)
    .delete()
    .eq('repo_url', repoUrl)

  if (error) {
    throw new Error(`Failed to clear existing chunks: ${error.message}`)
  }
}

async function insertChunkBatch(rows: SupabaseChunkRow[]): Promise<void> {
  const { error } = await supabase
    .from(TABLE_NAME)
    .insert(rows)

  if (error) {
    throw new Error(`Failed to insert chunk batch: ${error.message}`)
  }
}

function buildRAGContext(chunks: MatchedChunk[]): string {
  return chunks
    .map((c, idx) =>
      `[Source ${idx + 1}] ${c.file_path} (similarity: ${(c.similarity * 100).toFixed(0)}%)\n${c.content}`
    )
    .join('\n\n---\n\n')
}

// ── Indexing ──────────────────────────────────────────────────────────────────

export async function indexRepoFiles(
  repoUrl: string,
  files: GitHubFile[],
  onProgress: (message: string) => void
): Promise<void> {
  onProgress('Starting codebase indexing for RAG...')

  // Clear stale data before re-indexing
  try {
    await deleteExistingChunks(repoUrl)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Indexing failed during cleanup: ${message}`)
  }

  // Chunk all files
  onProgress('Chunking files...')

  const allChunks: CodeChunk[] = []
  for (const file of files) {
    const chunks = chunkCode(file.path, file.content)
    allChunks.push(...chunks)
  }

  if (allChunks.length === 0) {
    onProgress('⚠️ No chunks generated — skipping RAG indexing')
    return
  }

  onProgress(`Created ${allChunks.length} chunks from ${files.length} files`)

  // Generate embeddings
  onProgress('Generating embeddings — this may take a moment...')

  const texts = allChunks.map(c => c.chunk)
  const embeddings = await generateEmbeddingsBatch(texts, (current, total) => {
    if (current % EMBEDDING_PROGRESS_INTERVAL === 0 || current === total) {
      onProgress(`Generated ${current}/${total} embeddings...`)
    }
  })

  // Store in Supabase in batches
  onProgress('Storing chunks in Supabase...')

  let insertedCount = 0
  for (let i = 0; i < allChunks.length; i += SUPABASE_INSERT_BATCH_SIZE) {
    const chunkBatch = allChunks.slice(i, i + SUPABASE_INSERT_BATCH_SIZE)
    const embeddingBatch = embeddings.slice(i, i + SUPABASE_INSERT_BATCH_SIZE)
    const rows = buildChunkRows(repoUrl, chunkBatch, embeddingBatch)

    try {
      await insertChunkBatch(rows)
      insertedCount += rows.length
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      // Log but continue — partial indexing is better than none
      console.error(`Supabase insert batch failed (${i}-${i + SUPABASE_INSERT_BATCH_SIZE}):`, message)
    }
  }

  onProgress(`✅ Indexed ${insertedCount}/${allChunks.length} chunks into vector database`)
}

// ── Search ────────────────────────────────────────────────────────────────────

export async function searchCodeChunks(
  query: string,
  repoUrl: string,
  matchCount: number = RAG_MATCH_COUNT
): Promise<MatchedChunk[]> {
  if (!query.trim()) {
    throw new Error('Search query cannot be empty')
  }

  const queryEmbedding = await generateEmbedding(query)

  const { data, error } = await supabase.rpc('match_code_chunks', {
    query_embedding: queryEmbedding,
    match_threshold: RAG_MATCH_THRESHOLD,
    match_count: matchCount,
    filter_repo: repoUrl
  })

  if (error) {
    throw new Error(`Vector search failed: ${error.message}`)
  }

  return (data as MatchedChunk[]) ?? []
}

// ── RAG Chat ──────────────────────────────────────────────────────────────────

export async function answerQuestion(
  question: string,
  repoUrl: string
): Promise<string> {
  let chunks: MatchedChunk[]

  try {
    chunks = await searchCodeChunks(question, repoUrl)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Failed to search codebase: ${message}`)
  }

  if (chunks.length === 0) {
    return (
      'No relevant code found for your question. ' +
      'Try rephrasing, or make sure the repository has been analyzed first.'
    )
  }

  const context = buildRAGContext(chunks)

  try {
    const response = await anthropic.messages.create({
      model: MODEL,
      max_tokens: RAG_MAX_TOKENS,
      system: `You are a senior software architect with deep expertise in code analysis.
Answer questions about the codebase using only the provided code context.

Guidelines:
- Reference specific file names and line numbers when available
- Explain the why, not just the what
- If the context is insufficient to answer fully, say so and explain what additional context would help
- Keep answers concise but complete
- Use code snippets from the context to illustrate your points`,
      messages: [{
        role: 'user',
        content: `Codebase context:\n\n${context}\n\nQuestion: ${question}\n\nAnswer based on the provided context only.`
      }]
    })

    const answer = response.content[0]
    if (!answer || answer.type !== 'text') {
      throw new Error('Claude returned an unexpected response format')
    }

    return answer.text

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    throw new Error(`Failed to generate answer: ${message}`)
  }
}