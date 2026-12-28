// Which Claude Code session runs in which Orca tab. Neither the CLI nor the plugin API tells it, so
// this looks at a file Orca owns: the database its agent hooks report to, read-only. Anything
// unexpected (another Orca version, a locked file) means "unknown": chats are then opened again
// with Claude's own list to pick from, as before.
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { envGet, joinPath, type OrcaHost } from './cli.ts'
import { userDataDir } from './profile.ts'

/** A session id as Claude Code writes it: it is typed into a terminal, so only plain ones pass. */
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The Claude session of each tab, from the rows of the hook database (each a JSON document). */
export function sessionsOf(rows: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const row of rows) {
    let doc: { tabId?: unknown; source?: unknown; providerSession?: { key?: unknown; id?: unknown } | null } | null
    try {
      doc = JSON.parse(row) as typeof doc
    } catch {
      continue
    }
    const id = doc?.providerSession?.id
    if (typeof doc?.tabId !== 'string' || doc.source !== 'claude' || doc.providerSession?.key !== 'session_id') continue
    if (typeof id === 'string' && SESSION_ID.test(id)) out[doc.tabId] = id
  }
  return out
}

type SessionsReader = () => Promise<Record<string, string>>

let reader: SessionsReader = readHookDatabase

/** Tests swap Orca's database for a fake. */
export function setSessionsReader(next: SessionsReader | null): void {
  reader = next ?? readHookDatabase
}

/** Tab id → Claude session id, for the tabs Orca's hooks have heard from. Throws when it cannot be read. */
export function readClaudeSessions(): Promise<Record<string, string>> {
  return reader()
}

type SessionCheck = (id: string) => Promise<boolean | null>

let checker: SessionCheck = hasTranscript

/** Tests swap Claude's folder of conversations for a fake. */
export function setSessionCheck(next: SessionCheck | null): void {
  checker = next ?? hasTranscript
}

/**
 * Whether Claude Code has that conversation on disk, so that `/resume <id>` can open it. A session
 * nobody said anything in is never written: resuming it ends in "Session … was not found".
 * `null` when Claude's folder cannot be read: unknown, the id is then trusted as before.
 */
export function sessionSaved(id: string): Promise<boolean | null> {
  return checker(id)
}

async function hasTranscript(id: string): Promise<boolean | null> {
  const host: OrcaHost = { platform: process.platform, env: process.env }
  const home = envGet(host, host.platform === 'win32' ? 'USERPROFILE' : 'HOME')
  if (!home || !SESSION_ID.test(id)) return null
  const projects = joinPath(host, home, '.claude', 'projects')
  let folders: string[]
  try {
    folders = readdirSync(projects)
  } catch {
    return null
  }
  // Claude names a project's folder after its path in its own way: every folder is looked into
  // rather than that naming guessed.
  return folders.some((name) => existsSync(joinPath(host, projects, name, `${id}.jsonl`)))
}

async function readHookDatabase(): Promise<Record<string, string>> {
  const host: OrcaHost = { platform: process.platform, env: process.env }
  const dir = userDataDir(host)
  if (!dir) throw new Error('Orca data folder not found')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(joinPath(host, dir, 'agent-hooks', 'last-status.db'), { readOnly: true })
  try {
    // Oldest first, so the latest word about a tab wins.
    const rows = db.prepare('SELECT value FROM rows ORDER BY seq').all() as { value?: unknown }[]
    return sessionsOf(rows.map((r) => (typeof r.value === 'string' ? r.value : '')))
  } finally {
    db.close()
  }
}

/** Your last prompt and the agent's last answer in a conversation, with when that answer was written. */
export type Exchange = { prompt: string | null; message: string | null; at: number | null }

type Entry = {
  type?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  timestamp?: unknown
  message?: { content?: unknown } | null
}

/** The text parts of an entry's content; none when it carries a tool's result (not something you said). */
function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = content as { type?: unknown; text?: unknown }[]
  if (parts.some((p) => p?.type === 'tool_result')) return null
  const text = parts.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text as string).join('\n')
  return text || null
}

/**
 * The last exchange in the lines of a Claude Code conversation file (`<session>.jsonl`): the last
 * prompt you typed and the last answer after it. Sub-agents' lines, Claude's own notes and command
 * output (they start with a tag) are not yours. Lines that do not parse (a cut first line) are skipped.
 */
export function exchangeOf(lines: readonly string[]): Exchange | null {
  let prompt: string | null = null
  let message: string | null = null
  let at: number | null = null
  for (const line of lines) {
    let e: Entry
    try {
      e = JSON.parse(line) as Entry
    } catch {
      continue
    }
    if (!e || e.isSidechain === true || e.isMeta === true) continue
    const text = textOf(e.message?.content)?.trim()
    if (!text) continue
    if (e.type === 'user' && !text.startsWith('<')) {
      prompt = text
      message = null
      at = null
    } else if (e.type === 'assistant') {
      message = text
      const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN
      at = Number.isFinite(t) ? t : null
    }
  }
  return prompt || message ? { prompt, message, at } : null
}

/** How much of the end of a conversation file is read: files run to megabytes, the last exchange is at the end. */
const EXCHANGE_TAIL_BYTES = 512 * 1024

type ExchangeReader = (id: string) => Promise<Exchange | null>

let exchangeReader: ExchangeReader = readExchange

/** Tests swap Claude's conversation files for a fake. */
export function setExchangeReader(next: ExchangeReader | null): void {
  exchangeReader = next ?? readExchange
}

/** The last exchange of a Claude Code session from its file on disk; null when there is none to read. */
export function lastExchange(id: string): Promise<Exchange | null> {
  return exchangeReader(id)
}

/** The file read last and what it said, while it has not changed. */
let lastRead: { path: string; size: number; mtime: number; exchange: Exchange | null } | null = null

async function readExchange(id: string): Promise<Exchange | null> {
  const host: OrcaHost = { platform: process.platform, env: process.env }
  const home = envGet(host, host.platform === 'win32' ? 'USERPROFILE' : 'HOME')
  if (!home || !SESSION_ID.test(id)) return null
  const projects = joinPath(host, home, '.claude', 'projects')
  const path = readdirSync(projects)
    .map((name) => joinPath(host, projects, name, `${id}.jsonl`))
    .find((p) => existsSync(p))
  if (!path) return null
  const fd = openSync(path, 'r')
  try {
    const { size, mtimeMs } = fstatSync(fd)
    if (lastRead && lastRead.path === path && lastRead.size === size && lastRead.mtime === mtimeMs) return lastRead.exchange
    const length = Math.min(size, EXCHANGE_TAIL_BYTES)
    const buf = new Uint8Array(length)
    readSync(fd, buf, 0, length, size - length)
    const exchange = exchangeOf(new TextDecoder().decode(buf).split('\n'))
    lastRead = { path, size, mtime: mtimeMs, exchange }
    return exchange
  } finally {
    closeSync(fd)
  }
}
