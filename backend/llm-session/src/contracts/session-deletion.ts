export interface SessionDeletionReceipt {operationId: string; state: 'accepted'}
export type SessionDeletionAcceptance = {sessionId: string} & (SessionDeletionReceipt | {state: 'rejected'; code: string});
