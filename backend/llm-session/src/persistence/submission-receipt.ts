import type { SessionSubmission } from '@nestos/llm-flow/contracts';
import type { Round } from '../contracts';
import type { ISessionRepository } from './types';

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
    if (round.id !== submission.id || round.sessionId !== sessionId || !round.executions?.length) return undefined;
    const actual = round.submission ?? legacySubmission(round);
    if (actual?.id !== submission.id || actual.source.kind !== submission.source.kind
        || actual.source.ownerId !== submission.source.ownerId || actual.source.id !== submission.source.id) return undefined;
    const manifest = await reader.getManifest(sessionId);
    const committed = manifest.rootRoundId === submission.id || Object.values(manifest.branches).includes(submission.id)
        || Object.values(manifest.children).some(ids => ids.includes(submission.id));
    return committed ? round : undefined;
}
/** Compatibility decoding only; legacy origin never drives conversation policy. */
function legacySubmission(round: Round): SessionSubmission | undefined {
    const legacy = (round as Round & { projectDraft?: { projectId: string; draftId: string; submissionId: string } }).projectDraft;
    return legacy ? { id: legacy.submissionId, source: { kind: 'project-draft', ownerId: legacy.projectId, id: legacy.draftId } } : undefined;
}
