import { createPool } from '@openanalytics/postgres'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A dropped connection is a log line, not the end of the process.
 *
 * Spoken to a server that knows just enough of the protocol to accept a login
 * and then hang up, which is what a Postgres restart looks like from here. An
 * `error` event with no listener throws out of the socket callback, where no
 * caller can catch it.
 */

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header.write(type, 0)
  header.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}

const READY = message('Z', Buffer.from('I'))
const AUTHENTICATED = Buffer.concat([message('R', Buffer.alloc(4)), READY])

describe('the Postgres pool', () => {
  let server: Server
  let sockets: Socket[]
  let url: string
  let uncaught: Error[]
  const onUncaught = (error: Error): void => void uncaught.push(error)

  beforeEach(async () => {
    sockets = []
    uncaught = []
    server = createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => undefined)
      socket.once('data', () => socket.write(AUTHENTICATED))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `postgres://u:p@127.0.0.1:${String((server.address() as AddressInfo).port)}/d`
    process.prependListener('uncaughtException', onUncaught)
  })

  afterEach(async () => {
    process.removeListener('uncaughtException', onUncaught)
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  it('reports an idle connection the server closed, and opens another', async () => {
    const onError = vi.fn()
    const pool = createPool(url, { onError })
    ;(await pool.connect()).release()

    sockets[0]?.destroy()

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    expect(pool.totalCount).toBe(0)
    ;(await pool.connect()).release()
    expect(sockets).toHaveLength(2)
    await pool.end()
    expect(uncaught).toEqual([])
  })

  it('survives losing a checked-out connection between two statements', async () => {
    const pool = createPool(url)
    const client = await pool.connect()
    const ended = new Promise((resolve) => client.once('end', resolve))

    sockets[0]?.destroy()
    await ended

    await expect(client.query('SELECT 1')).rejects.toThrow()
    client.release()
    expect(pool.totalCount).toBe(0)
    await pool.end()
    expect(uncaught).toEqual([])
  })
})
