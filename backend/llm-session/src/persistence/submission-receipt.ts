import type { SessionSubmission } from '@nestos/llm-flow/contracts';
import type { Round } from '../contracts';
import type { ConversationManifest, ISessionRepository } from './types';

type SubmissionReader = Pick<ISessionRepository, 'readDocument' | 'getManifest'>;
/** Match original input as well as the durable history identity; never reinterpret current defaults. */
export async function hasMatchingCommittedSubmission(reader: SubmissionReader, sessionId: string, submission: SessionSubmission, digest: string): Promise<boolean> {
    const round = await readCommittedSubmission(reader, sessionId, submission);
    if (!round) return false;
    if (!round.submissionDigest) throw Object.assign(new Error('Historical request has no content receipt; inspect history before using a new identity'), {code: 'QUEUE_IDENTITY_UNVERIFIABLE'});
    if (round.submissionDigest !== digest) throw Object.assign(new Error('Submission identity already belongs to another request'), {code: 'QUEUE_CONFLICT'});
    return true;
}

/** A round body alone is insufficient: its history index must also be committed. */
export async function hasCommittedSubmission(reader: SubmissionReader, sessionId: string, submission: SessionSubmission): Promise<boolean> {
    return !!await readCommittedSubmission(reader, sessionId, submission);
}

async function readCommittedSubmission(reader: SubmissionReader, sessionId: string, submission: SessionSubmission): Promise<Round | undefined> {
    const raw = await reader.readDocument(sessionId, `round-${submission.id}.json`);
    if (!raw) return undefined;
    const round = JSON.parse(raw) as Round;
    const source = submissionSource(round, submission.id, sessionId);
    if (!source || source.kind !== submission.source.kind || source.ownerId !== submission.source.ownerId || source.id !== submission.source.id) return undefined;
    const manifest = await reader.getManifest(sessionId);
    const committed = manifest.rootRoundId === submission.id || Object.values(manifest.branches).includes(submission.id)
        || Object.values(manifest.children).some(ids => ids.includes(submission.id));
    return committed ? round : undefined;
}

/** Bind already owns the round document and index from one transaction. Other cases retain the explicit receipt lookup. */
export function indexedSubmissionSource(round: Round, documentId: string, manifest: ConversationManifest): SessionSubmission['source'] | undefined {
    const source = submissionSource(round, documentId, manifest.id);
    if (!source || manifest.branchMeta?.[manifest.currentBranch]?.roundOverrides?.[round.id]) return;
    const indexed = manifest.rootRoundId === round.id || manifest.branches[manifest.currentBranch] === round.id
        || round.historyParentIds.some(parent => manifest.children[parent]?.includes(round.id));
    return indexed ? source : undefined;
}

function submissionSource(round: Round, documentId: string, sessionId: string): SessionSubmission['source'] | undefined {
    if (documentId !== round.id || round.sessionId !== sessionId || !round.executions?.length) return;
    const submission = round.submission ?? legacySubmission(round);
    if (submission?.id !== round.id || !submission.source) return;
    const {kind, ownerId, id} = submission.source;
    if (![kind, ownerId, id].every(value => typeof value === 'string' && value.length > 0)) return;
    return {kind, ownerId, id};
}
/** Compatibility decoding only; legacy origin never drives conversation policy. */
function legacySubmission(round: Round): SessionSubmission | undefined {
    const legacy = (round as Round & { projectDraft?: { projectId: string; draftId: string; submissionId: string } }).projectDraft;
    return legacy ? { id: legacy.submissionId, source: { kind: 'project-draft', ownerId: legacy.projectId, id: legacy.draftId } } : undefined;
}
