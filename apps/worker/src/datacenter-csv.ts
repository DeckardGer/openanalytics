import { setImmediate } from 'node:timers/promises'
import { DATACENTER_MAX_PREFIXES, ipIntervalToCidrs } from '@openanalytics/domain'

// These networks sell server, VPS and colocation capacity. Restrict this to
// the hosting ASNs themselves, never every network owned by the same parent.
// In particular exclude mixed, CDN and gateway networks (Amazon 16509,
// Google 15169, Microsoft 8075, Akamai 20940, Cloudflare 13335, Fastly 54113,
// Zscaler 22616). New entries require reviewing the network's customer use.
const hostingAsns = new Set([
  24940,
  213230, // Hetzner
  16276, // OVH
  12876, // Scaleway
  51167,
  141995, // Contabo
  45102, // Alibaba Cloud
  132203, // Tencent Cloud
  60781,
  16265, // Leaseweb
  47583, // Hostinger
  9009, // M247
])

/** DB-IP IP to ASN Lite (CC BY 4.0). Stream the monthly CSV so neither the
 * full decompressed database nor organisation names need to be retained.
 * Only the first three fields are used. The fourth may contain quoted commas. */
export async function readHostingAsns(response: Response, hosting: Set<string>) {
  const parse = (line: string) => {
    const fields = /^([^,]{1,45}),([^,]{1,45}),(\d{1,10}),/.exec(line)
    if (!fields) throw new Error('invalid ASN row')
    if (!hostingAsns.has(Number(fields[3]))) return
    for (const prefix of ipIntervalToCidrs(fields[1]!, fields[2]!)) {
      hosting.add(prefix)
      if (hosting.size > DATACENTER_MAX_PREFIXES) throw new Error('too many ranges')
    }
  }
  await readFeedLines(response, 64, true, parse)
}

export class FeedTooLarge extends Error {}

/** Bound both sides of decompression and keep only one partial line. All
 * fields we use are ASCII, so non-ASCII location and organisation names
 * need no decoding. Yield periodically even on a fast local connection. */
export async function readFeedLines(
  response: Response,
  maxMiB: number,
  gzip: boolean,
  parse: (line: string) => void,
) {
  if (!response.body) throw new Error('empty feed')
  let compressed = 0
  let expanded = 0
  const body = gzip
    ? response.body
        .pipeThrough(
          new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
            transform(chunk, controller) {
              compressed += chunk.byteLength
              if (compressed > 16 * 1024 * 1024) throw new FeedTooLarge()
              controller.enqueue(chunk as Uint8Array<ArrayBuffer>)
            },
          }),
        )
        .pipeThrough(new DecompressionStream('gzip'))
    : response.body
  const reader = body.getReader()
  let count = 0
  let tail = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      expanded += value.byteLength
      if (expanded > maxMiB * 1024 * 1024) throw new FeedTooLarge()
      const lines = (tail + Buffer.from(value).toString('latin1')).split('\n')
      tail = lines.pop()!
      if (tail.length > 4096) throw new FeedTooLarge('oversized row')
      for (const line of lines) {
        if (line.length > 4096) throw new FeedTooLarge('oversized row')
        if (++count % 4096 === 0) await setImmediate()
        parse(line)
      }
    }
    if (tail) parse(tail)
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
