// A door for the board shown from another machine. That board's worker reaches this one through
// `orca plugin dev request --environment <server>`, a new process and a new connection for every
// request (2.5 s and more from an office machine). Once asked (`remote.open`), this worker also
// answers the same requests over HTTP on the machine's Tailscale address, where one costs a few
// milliseconds. Only that address is listened on, and only requests carrying the token are answered.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { createGzip, gzipSync } from 'node:zlib'

/** `run`: this run of the worker. What was asked of an earlier run cannot be looked up in this one. */
export type RemoteDoor = { address: string; port: number; token: string; run: string }
export type RemoteHandler = (input: never) => unknown

/** Tried first, so the door stays where it was when the worker is loaded again. */
const PORT = 4927
/** One request: the largest is a piece of a picture, far below this. */
const MAX_BODY_BYTES = 2 * 1024 * 1024

/** This machine's address on its tailnet (Tailscale gives out 100.64.0.0/10), or null without one. */
export function tailnetAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      const m = /^100\.(\d+)\./.exec(a.address)
      if (a.family === 'IPv4' && !a.internal && m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return a.address
    }
  }
  return null
}

export function newToken(): string {
  return randomBytes(32).toString('hex')
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(token, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** What a request answered: kept a while, for a board that asks again because the answer never came. */
export type Answer = { ok: true; result: unknown } | { ok: false; error: string }
const KEEP_ANSWERS_MS = 10 * 60_000

/**
 * Does each numbered request once. A board on a poor line may not hear the answer and asks again
 * with the same number: it is told the answer kept here, or waits for the one still being worked
 * on, so a message is never typed into a chat twice.
 */
export function onceOnly(now: () => number = Date.now): (id: string, work: () => Promise<Answer>) => { answer: Promise<Answer>; known: boolean } {
  const kept = new Map<string, { at: number; answer: Promise<Answer> }>()
  return (id, work) => {
    for (const [old, k] of kept) if (now() - k.at > KEEP_ANSWERS_MS) kept.delete(old)
    const before = kept.get(id)
    if (before) return { answer: before.answer, known: true }
    const answer = work()
    kept.set(id, { at: now(), answer })
    return { answer, known: false }
  }
}

/**
 * Opens the door when the worker starts, and goes on trying. Right after Orca loads the worker
 * again it may refuse the storage for a moment ("not enabled with current consent"), and at
 * Windows' start Tailscale may not be up: tried once, the door stayed shut until another machine
 * asked for it the slow way. `open` answers when it is open, or when none is wanted.
 */
export async function keepOpening(
  open: () => Promise<unknown>,
  log: (line: string) => void,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((done) => {
      const timer = setTimeout(done, ms) as { unref?: () => void }
      timer.unref?.()
    })
): Promise<void> {
  let said = ''
  for (let ms = 500; ; ms = Math.min(ms * 2, 30_000)) {
    try {
      await open()
      return
    } catch (err) {
      const why = (err as Error).message
      if (why !== said) log(`the door for other machines did not open, trying again: ${(said = why)}`)
    }
    await wait(ms)
  }
}

/** Below this a packed answer is hardly smaller: it still takes one packet. */
const PACK_FROM_CHARS = 1000

/**
 * An answer packed (gzip) for a board that takes it so, which every board does by itself (`fetch`
 * asks for it and unpacks it). The whole board goes over every few seconds: 134 KB as it is, 17 KB
 * packed, on what may be a mobile line. Null when it goes as it is.
 */
export function packed(text: string, accepts: string | undefined): Uint8Array | null {
  return text.length >= PACK_FROM_CHARS && takesGzip(accepts) ? gzipSync(text) : null
}

export function takesGzip(accepts: string | undefined): boolean {
  return /\bgzip\b(?!\s*;\s*q=0(?:\.0*)?\s*(?:,|$))/i.test(accepts ?? '')
}

/** A request that took this long at the door is written in the log. */
const SLOW_MS = 5000

/** An open door: where it is, a way to tell the boards listening what changed, and a way to shut it. */
export type OpenDoor = { door: RemoteDoor; tell(name: string, payload: unknown): void; close(): void }

/** A line this often on a quiet stream, so a listener can tell a dead one from a quiet one. */
const PING_MS = 15_000

/**
 * Starts answering `handlers` over HTTP: `POST /request` with `{ name, input }` and the token as
 * a bearer answers `{ ok: true, result }` or `{ ok: false, error }`. `GET /events` is a stream
 * (server-sent events) of what `tell` is given, as `{ name, payload }`: the board changing, which
 * a board on another machine would otherwise have to keep asking for. Rejects when the machine
 * has no tailnet address or no port can be listened on.
 */
export function openDoor(handlers: Map<string, RemoteHandler>, token: string, port: number = PORT, log: (line: string) => void = () => undefined): Promise<OpenDoor> {
  const address = tailnetAddress()
  if (!address) return Promise.reject(new Error('This machine has no Tailscale address'))
  const listeners = new Set<{ write(text: string): void; end(): void }>()
  const run = randomBytes(8).toString('hex')
  const once = onceOnly()
  const server = createServer((req, res) => {
    const answer = (status: number, body: unknown): void => {
      const text = JSON.stringify(body)
      const small = packed(text, req.headers['accept-encoding'])
      res.writeHead(status, { 'content-type': 'application/json', ...(small ? { 'content-encoding': 'gzip' } : {}) })
      res.end(small ?? text)
    }
    // Alt+K pressed in the server's web client, shown in a browser tab on the other machine: that
    // page takes the key before Orca sees it, so it posts it here (a plain no-cors fetch, which can
    // carry no header: the token is in the body) and the boards listening hear `keys.bring`.
    if (req.method === 'POST' && req.url === '/key') {
      const chunks: Uint8Array[] = []
      let size = 0
      req.on('data', (chunk: Uint8Array) => {
        size += chunk.length
        if (size > 4096) req.destroy()
        else chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          // `what`: 'key' (Alt+K), 'mark' (you clicked in a terminal there: where, for later), or a
          // word of what the page did, for the other machine's log.
          const { token: given, from, what } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: unknown; from?: unknown; what?: unknown }
          const payload = { from: String(from ?? ''), what: typeof what === 'string' && /^[a-z-]{1,24}$/.test(what) ? what : 'key' }
          if (typeof given === 'string' && sameToken(given, token)) send(`data: ${JSON.stringify({ name: 'keys.bring', payload })}\n\n`)
        } catch {
          // Not a key from the page: nothing to tell.
        }
        res.writeHead(204, { 'access-control-allow-origin': '*' })
        res.end()
      })
      return
    }
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    if (!sameToken(given, token)) return answer(401, { ok: false, error: 'unauthorized' })
    if (req.method === 'GET' && req.url === '/events') {
      const zip = takesGzip(req.headers['accept-encoding']) ? createGzip() : null
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', ...(zip ? { 'content-encoding': 'gzip' } : {}) })
      zip?.on('error', () => undefined)
      zip?.pipe(res)
      // Each event is pushed out at once: the packer would otherwise hold it back for more to come.
      const listener = zip ? { write: (text: string) => (zip.write(text), zip.flush()), end: () => zip.end() } : res
      listener.write(': open\n\n')
      listeners.add(listener)
      req.on('close', () => {
        listeners.delete(listener)
        zip?.destroy()
      })
      return
    }
    if (req.method !== 'POST' || req.url !== '/request') return answer(404, { ok: false, error: 'not found' })
    const chunks: Uint8Array[] = []
    let size = 0
    req.on('data', (chunk: Uint8Array) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) req.destroy()
      else chunks.push(chunk)
    })
    req.on('end', () => {
      void (async () => {
        try {
          // `once`: the request's number. `again`: it was asked before, of the run `of`, and no answer came (`why`).
          const said = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name?: unknown; input?: unknown; once?: unknown; again?: unknown; of?: unknown; why?: unknown }
          const { name, input } = said
          const handler = typeof name === 'string' ? handlers.get(name) : undefined
          if (!handler) return answer(200, { ok: false, error: `no panel handler named ${String(name)}`, run })
          const began = Date.now()
          const work = async (): Promise<Answer> => {
            try {
              return { ok: true, result: (await handler(input as never)) ?? null }
            } catch (err) {
              return { ok: false, error: (err as Error).message }
            }
          }
          const tell = (how: string): void => log(`${String(name)} asked again from another machine (${String(said.why ?? '').slice(0, 60)}): ${how}`)
          if (typeof said.once !== 'string' || !said.once) {
            if (said.again) tell('answered anew')
            answer(200, { ...(await work()), run })
          } else if (said.again && said.of !== run) {
            // Asked of a worker that is gone: whether it was done there is not known here.
            tell('not done, the worker was loaded again in between')
            answer(200, { ok: false, error: 'restarted', restarted: true, run })
          } else {
            const { answer: result, known } = once(said.once, work)
            if (said.again) tell(known ? 'done once, the answer told again' : 'it had not arrived before')
            answer(200, { ...(await result), run })
          }
          if (Date.now() - began > SLOW_MS) log(`${String(name)} took ${Date.now() - began} ms at the door`)
        } catch (err) {
          answer(200, { ok: false, error: (err as Error).message })
        }
      })()
    })
  })
  // The door does not keep the worker alive on its own.
  server.unref()
  const send = (text: string): void => {
    for (const listener of listeners) {
      try {
        listener.write(text)
      } catch {
        listeners.delete(listener)
      }
    }
  }
  const ping = setInterval(() => send(': ping\n\n'), PING_MS)
  ;(ping as { unref?: () => void }).unref?.()
  const open = (door: RemoteDoor): OpenDoor => ({
    door,
    tell: (name, payload) => {
      if (listeners.size) send(`data: ${JSON.stringify({ name, payload })}\n\n`)
    },
    close: () => {
      clearInterval(ping)
      for (const listener of listeners) listener.end()
      listeners.clear()
      server.close()
      server.closeAllConnections()
    }
  })
  return new Promise((resolve, reject) => {
    let fallback = false
    server.on('error', (err: Error & { code?: string }) => {
      // The usual port is taken (an older worker still going), or Windows holds it back (a range
      // reserved for Hyper-V, which moves at a restart: 4895-4994 on 2026-12-30): any free one will do.
      if (!fallback && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        fallback = true
        server.listen(0, address)
      } else reject(err)
    })
    server.on('listening', () => resolve(open({ address, port: server.address().port, token, run })))
    server.listen(port, address)
  })
}
