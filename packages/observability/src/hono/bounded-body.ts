import { ApiError } from '@openanalytics/contracts'
import type { MiddlewareHandler } from 'hono'

/**
 * Reads a request body, holding at most `maxBytes` of it.
 *
 * `null` means the body is over the limit. `Request.arrayBuffer()`, `.text()`
 * and `.json()` all buffer whatever arrives before any caller can look at its
 * size, so a limit checked afterwards protects nothing: the process is killed
 * for memory before the 413 is written.
 *
 * A declared length over the limit is refused without reading. A chunked body
 * declares none, so the bytes that arrive are counted and the stream is
 * cancelled at the first one too many.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) return null
  if (request.body === null) return new Uint8Array(0)

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * Refuses a request whose body is over `maxBytes`, before any handler reads it.
 *
 * A body with a declared length passes through untouched: HTTP framing ends it
 * at that length. One without is read here, up to the limit, and handed on.
 */
export function limitRequestBody(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    const request = c.req.raw
    const declared = request.headers.get('content-length')
    const framed = declared !== null && Number(declared) <= maxBytes
    if (request.body !== null && !framed) {
      const body = await readBoundedBody(request, maxBytes)
      if (body === null) {
        throw new ApiError('PAYLOAD_TOO_LARGE', 'The request body is too large.', {
          details: { reason: 'body_too_large', limit: maxBytes },
        })
      }
      c.req.raw = new Request(request, { body })
    }
    await next()
  }
}
