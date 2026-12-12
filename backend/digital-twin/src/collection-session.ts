const COLLECTION_SESSION_PREFIX = 'twin-collection-';
const collectionIdentity = /^twin-collection-(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|manual-collection-[a-z0-9_-]{1,100})(?:-tool)?$/i;

export function collectionSessionId(runId: string): string {return COLLECTION_SESSION_PREFIX + runId;}

/** Legacy Tool sessions used the reserved suffix; Flow sessions already recorded their parent. */
export function isCollectionExecutionSession(session: {id: string; parentSessionId?: string | null}): boolean {
    return collectionIdentity.test(session.id) || collectionIdentity.test(session.parentSessionId ?? '');
}
