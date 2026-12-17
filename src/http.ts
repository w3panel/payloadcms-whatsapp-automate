import type { PayloadRequest } from 'payload'

export const json = (body: object, status = 200): Response =>
  Response.json(body, { headers: { 'Cache-Control': 'no-store' }, status })

/** The raw request body, or undefined when it is over the limit. */
export const readBody = async (
  req: PayloadRequest,
  maxBytes: number,
): Promise<ArrayBuffer | undefined> => {
  if (Number(req.headers.get('content-length')) > maxBytes) return undefined
  const body = (await req.arrayBuffer?.()) ?? new ArrayBuffer(0)
  return body.byteLength > maxBytes ? undefined : body
}
