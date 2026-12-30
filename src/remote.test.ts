// The door for a board on another machine: what a request asked twice does.
import { assert, test } from 'orca/testing'
import { gunzipSync } from 'node:zlib'
import { keepOpening, onceOnly, packed, takesGzip, type Answer } from './remote.ts'

test('a request asked again is done once: it waits for the same work, and later hears the same answer', async () => {
  let done = 0
  let finish = (_: Answer): void => undefined
  const once = onceOnly()
  const work = () => (done++, new Promise<Answer>((r) => (finish = r)))
  const first = once('a', work)
  const again = once('a', work)
  assert.equal(first.known, false)
  assert.equal(again.known, true, 'still being worked on')
  finish({ ok: true, result: 1 })
  assert.deepEqual(await again.answer, { ok: true, result: 1 })
  assert.deepEqual(await once('a', work).answer, { ok: true, result: 1 }, 'and after it is done')
  assert.equal(done, 1)
  void once('b', work)
  assert.equal(done, 2, 'another number is another request')
})

test('answers are forgotten after a while', () => {
  let now = 0
  const once = onceOnly(() => now)
  const work = async (): Promise<Answer> => ({ ok: true, result: null })
  once('a', work)
  now = 9 * 60_000
  assert.equal(once('a', work).known, true)
  now = 11 * 60_000
  assert.equal(once('a', work).known, false)
})

test('a door that does not open at first is tried until it does, each reason logged once', async () => {
  const said: string[] = []
  const waits: number[] = []
  let n = 0
  await keepOpening(
    async () => {
      if (++n < 4) throw new Error(n < 3 ? 'not enabled with current consent' : 'no Tailscale address')
    },
    (line) => said.push(line),
    async (ms) => void waits.push(ms)
  )
  assert.equal(n, 4)
  assert.deepEqual(waits, [500, 1000, 2000])
  assert.equal(said.length, 2)
})

test('a board goes over packed, and comes out the same; a small answer or an old client gets it as it is', () => {
  const board = JSON.stringify({ cards: Array.from({ length: 180 }, (_, i) => ({ key: `tab${i}`, title: `대화 ${i}`, worktreeId: 'repo::C:/Dropbox/Vibe' })) })
  const small = packed(board, 'gzip, deflate')
  assert.ok(small && small.length < board.length / 4)
  assert.equal(gunzipSync(small).toString('utf8'), board)
  assert.equal(packed('{"ok":true}', 'gzip'), null)
  assert.equal(packed(board, undefined), null)
  assert.equal(takesGzip('br, gzip;q=0'), false)
  assert.equal(takesGzip('gzip;q=0.5, br'), true)
})
