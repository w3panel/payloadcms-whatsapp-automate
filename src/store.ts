import type { Payload, PayloadRequest, Where } from 'payload'

// Every Local API call here is the plugin's own bookkeeping, so it bypasses access control
// explicitly. The collections are closed to everyone else.

type Scope = { payload: Payload; req?: PayloadRequest }

export const findOne = async <TDoc>(
  { payload, req }: Scope,
  collection: string,
  where: Where,
): Promise<TDoc | undefined> => {
  const { docs } = await payload.find({
    collection,
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    where,
  })
  return docs[0] as TDoc | undefined
}

/**
 * Creates a record, or returns the one that already has this unique key. Looking again after a
 * failed insert works on every database, whatever its unique violation error looks like.
 */
export const createOnce = async <TDoc>(
  scope: Scope,
  collection: string,
  uniqueField: string,
  data: Record<string, unknown>,
): Promise<{ created: boolean; doc: TDoc }> => {
  const where: Where = { [uniqueField]: { equals: data[uniqueField] } }
  const existing = await findOne<TDoc>(scope, collection, where)
  if (existing) return { created: false, doc: existing }
  try {
    const doc = await scope.payload.create({
      collection,
      data,
      depth: 0,
      overrideAccess: true,
      req: scope.req,
    })
    return { created: true, doc: doc as TDoc }
  } catch (error) {
    // Without `req`: the winning insert may not be visible inside this transaction.
    const winner = await findOne<TDoc>({ payload: scope.payload }, collection, where)
    if (winner) return { created: false, doc: winner }
    // Database errors can repeat the values being saved, which must not reach the logs.
    const code = (error as { cause?: { code?: string } }).cause?.code
    throw new Error(`Could not save a ${collection} record${code ? ` (${code})` : ''}`)
  }
}

/**
 * Updates a record only while it still matches `where`, in one statement, and returns undefined
 * when it no longer does. This is what stops two workers from sending the same message.
 *
 * It calls the database adapter because `payload.update` reads and writes in separate steps.
 * Collection hooks do not run.
 */
export const updateIf = async <TDoc>(
  payload: Payload,
  collection: string,
  where: Where,
  data: Partial<TDoc>,
): Promise<TDoc | undefined> => {
  const doc = await payload.db.updateOne({
    collection,
    data: { ...data, updatedAt: new Date().toISOString() },
    where,
  })
  return (doc as null | TDoc) ?? undefined
}
