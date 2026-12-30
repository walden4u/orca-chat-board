// The short way to the server's Chat Board. A request through the orca CLI is a new process and
// a new connection each time (2.5 s and more from an office machine). Asked once that way
// (`remote.open`), the server's worker answers the same requests over HTTP on its Tailscale
// address, which costs a few milliseconds. Whenever that door does not answer, the CLI is used.
import { requestRemote } from './cli.ts'

/** `run`: which run of the server's worker answers there (empty: an older one, that cannot be asked twice). */
type Door = { url: string; token: string; run: string }

let door: Door | null = null
/** The door that answered last: after a break it is tried again as it was, before the CLI is asked for one. */
let last: Door | null = null
let coming: Promise<void> | null = null
let backAt = 0
let opening: Promise<void> | null = null
/** Not asked for again before this time: a server that has no door is not asked on every request. */
let retryAt = 0
const RETRY_MS = 60_000
/** The same for a server that had one a moment ago: the line was down, not the door. */
const RETRY_SOON_MS = 10_000
/**
 * How long each try waits for an answer. A mobile line drops a connection without a word: then no
 * answer ever comes on it, while a new connection answers at once. All tries together stay under
 * the 30 seconds after which the panel gives up. A request still being worked on is not done a
 * second time (see `once`): the next try waits for the same work.
 */
const TRIES_MS = [5000, 7000, 13_000]
/** For a server that cannot tell a request asked twice: one try. */
const ONE_TRY_MS = [26_000]
/** Nothing listens there: the server's worker is most likely being loaded again. */
const REFUSED_WAIT_MS = 700
/** The CLI takes seconds: later than this into a request, its answer would come too late. */
const LATE_MS = 15_000
const BACK_MS = 4000

/** Requests whose answer never came. The same one asked again (you press Send again) goes by the same number. */
const unsure = new Map<string, { once: string; of: string; at: number }>()
const UNSURE_MS = 5 * 60_000
const newId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/** Asked again with no harm done: when the door fails mid-request, these go the long way at once. */
const REPEATABLE = new Set(['board.get', 'chat.preview', 'seen.check', 'attach.put', 'attach.drop', 'card.seen', 'judge.tally'])
/** The door was never reached: nothing was asked, so anything may go the long way. */
const NOT_REACHED = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EADDRNOTAVAIL'])

export function isDirect(): boolean {
  return door !== null
}

/** Where the server's web client page posts Alt+K (see webtab.ts `keyHook`), while there is a door. */
export function keyDoor(): { url: string; token: string } | null {
  return door ? { url: `${door.url}/key`, token: door.token } : null
}

/** Forgets the door: the server shown has changed. */
export function forgetDoor(): void {
  door = null
  last = null
  coming = null
  backAt = 0
  unsure.clear()
  opening = null
  retryAt = 0
  stopListening()
}

// ---------- what the server tells of its own accord ----------

/** The server sends a line at least every 15 s; this long without one, the stream is dead. */
const QUIET_MS = 40_000
let hear: ((name: string, payload: unknown) => void) | null = null
let stream: { of: Door; stop: AbortController; at: number } | null = null

/** Whether the server's changes are arriving by themselves (then the board need not be asked for). */
export function isListening(): boolean {
  return stream !== null && stream.of === door && Date.now() - stream.at < QUIET_MS
}

/** Sets who hears what the server tells (`board.changed`); the stream follows the door by itself. */
export function onServerEvent(listener: (name: string, payload: unknown) => void): void {
  hear = listener
}

function stopListening(): void {
  stream?.stop.abort()
  stream = null
}

/** One event stream block (`data: …` lines) as the server's `{ name, payload }`, or null for a ping. */
export function parseEvent(block: string): { name: string; payload: unknown } | null {
  const data = block
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!data) return null
  try {
    const event = JSON.parse(data) as { name?: unknown; payload?: unknown }
    return typeof event.name === 'string' ? { name: event.name, payload: event.payload } : null
  } catch {
    return null
  }
}

/** Reads the server's event stream until it ends; called whenever a door is there with no stream. */
function listen(to: Door, log: (line: string) => void): void {
  if (stream?.of === to) return
  stopListening()
  const mine = { of: to, stop: new AbortController(), at: Date.now() }
  stream = mine
  void (async () => {
    try {
      const res = await fetch(`${to.url}/events`, { headers: { authorization: `Bearer ${to.token}` }, signal: mine.stop.signal })
      if (res.status !== 200 || !res.body) throw new Error(`the server's door answered ${res.status}`)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        mine.at = Date.now()
        text += decoder.decode(value, { stream: true })
        let end: number
        while ((end = text.indexOf('\n\n')) >= 0) {
          const event = parseEvent(text.slice(0, end))
          text = text.slice(end + 2)
          if (event) hear?.(event.name, event.payload)
        }
      }
    } catch (err) {
      if (!mine.stop.signal.aborted) log(`the server's changes stopped arriving: ${(err as Error).message}`)
    } finally {
      // The next request finds no stream and starts one, or finds the door gone and asks for it.
      if (stream === mine) stream = null
    }
  })()
}

/** Called now and then: starts the stream when a door is there without one, ends one gone quiet. */
export function keepListening(log: (line: string) => void): void {
  if (stream && Date.now() - stream.at >= QUIET_MS) stopListening()
  if (door && !stream) listen(door, log)
}

type Extra = { once?: string; again?: boolean; of?: string; why?: string }

async function post(to: Door, name: string, input: unknown, ms: number, extra: Extra = {}): Promise<unknown> {
  const res = await fetch(`${to.url}/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${to.token}` },
    body: JSON.stringify({ name, input: input ?? null, ...extra }),
    signal: AbortSignal.timeout(ms)
  })
  if (res.status !== 200) throw Object.assign(new Error(`the server's door answered ${res.status}`), { door: true })
  const answer = (await res.json()) as { ok?: boolean; result?: unknown; error?: string; run?: string; restarted?: boolean }
  if (answer.run) to.run = answer.run
  if (answer.restarted) throw Object.assign(new Error('restarted'), { restarted: true })
  if (answer.ok !== true) throw new Error(answer.error ?? 'the request failed')
  return answer.result
}

/** Asks the server for its door and tries it; `log` hears how it went. */
function open(target: string, log: (line: string) => void): Promise<void> {
  return (opening ??= (async () => {
    try {
      const said = (await requestRemote(target, 'remote.open', null)) as { address?: string; port?: number; token?: string; run?: string; error?: string } | null
      if (!said?.address || !said.port || !said.token) throw new Error(said?.error ?? 'the server has no door (an older Chat Board?)')
      const found: Door = { url: `http://${said.address}:${said.port}`, token: said.token, run: said.run ?? '' }
      const began = Date.now()
      await post(found, 'trace', { message: 'a board on another machine reached the door' }, ONE_TRY_MS[0]!)
      door = last = found
      log(`talking to the server directly at ${said.address}:${said.port} (${Date.now() - began} ms a request)`)
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } }
      retryAt = Date.now() + (last ? RETRY_SOON_MS : RETRY_MS)
      log(`no direct way to the server, the orca CLI is used: ${e.cause?.code ?? ''} ${e.message.split('\n').pop()}`.replace('  ', ' '))
    } finally {
      opening = null
    }
  })())
}

/** After a break: the door that answered last, tried on a new connection. All who ask meanwhile wait for the one try. */
function comeBack(log: (line: string) => void): Promise<void> {
  return (coming ??= (async () => {
    const to = last
    try {
      if (!to || Date.now() < backAt) return
      backAt = Date.now() + BACK_MS
      await post(to, 'trace', { message: 'a board on another machine is back at the door after a break' }, BACK_MS)
      if (last === to) door = to
      log('the direct way to the server works again')
    } catch {
      // Still down, or the door has moved: the CLI is asked for it.
    } finally {
      coming = null
    }
  })())
}

type Failure = Error & { door?: boolean; restarted?: boolean; cause?: { code?: string } }
const NOT_SURE = '서버의 답을 받지 못했습니다(통신 불안정). 그대로 다시 보내세요. 이미 전달됐으면 두 번 들어가지 않습니다.'
const LOST = '서버와의 직접 연결이 요청 도중에 끊겼습니다. 처리됐는지 확인한 뒤 다시 시도하세요.'

/** A request to the server's Chat Board: over the door when there is one, else through the CLI. */
export async function askServer(target: string, name: string, input: unknown, log: (line: string) => void): Promise<unknown> {
  const began = Date.now()
  if (!door && last) await comeBack(log)
  const through = door
  if (through) {
    const repeatable = REPEATABLE.has(name)
    const what = repeatable ? '' : JSON.stringify([name, input ?? null])
    for (const [k, u] of unsure) if (began - u.at > UNSURE_MS) unsure.delete(k)
    const before = repeatable ? undefined : unsure.get(what)
    const once = before?.once ?? newId()
    const of = before?.of ?? through.run
    const numbered = !repeatable && !!of
    const tries = repeatable || numbered ? TRIES_MS : ONE_TRY_MS
    let reached = !!before
    let why = before ? 'no answer the last time' : ''
    let refused = 0
    for (let n = 0; n < tries.length; n++) {
      try {
        const answer = await post(through, name, input, tries[n]!, {
          ...(numbered ? { once, of } : {}),
          ...(why ? { again: true, why } : {})
        })
        unsure.delete(what)
        if (n) log(`${name} answered on try ${n + 1} after ${Date.now() - began} ms (${why})`)
        return answer
      } catch (err) {
        const e = err as Failure
        if (e.restarted) {
          unsure.delete(what)
          throw new Error(LOST)
        }
        const broken = e.door === true || e.name === 'TypeError' || e.name === 'TimeoutError' || e.name === 'AbortError'
        // An answer of the handler's own (an error it threw) is the answer.
        if (!broken) {
          unsure.delete(what)
          throw err
        }
        why = e.cause?.code ?? e.message
        if (e.door) {
          // Another key, or not the door at all: only the server can say, through the CLI.
          last = null
          break
        }
        if (e.cause?.code && NOT_REACHED.has(e.cause.code)) {
          // Nothing was asked: once more in a moment, also where one try is all there is.
          if (refused++ < 2) {
            await new Promise((done) => setTimeout(done, REFUSED_WAIT_MS))
            n = Math.min(n, tries.length - 2)
          }
        } else reached = true
      }
    }
    if (door === through) door = null
    log(`the direct way to the server failed (${why}), ${name} after ${Date.now() - began} ms`)
    // Asked and maybe done there: a message must not be typed into a chat twice.
    if (reached && !repeatable) {
      if (numbered) unsure.set(what, { once, of, at: Date.now() })
      if (!opening && Date.now() >= retryAt) void open(target, log)
      throw new Error(numbered ? NOT_SURE : LOST)
    }
    if (Date.now() - began > LATE_MS) throw new Error('서버의 답이 없습니다(통신 불안정). 잠시 뒤 다시 시도하세요.')
  }
  if (!door && !opening && Date.now() >= retryAt) void open(target, log)
  return requestRemote(target, name, input)
}
