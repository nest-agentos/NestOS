import {FSError, type IFileSystem} from '@nestos/vfs-core';
import type {TargetRef} from '@nestos/llm-flow/contracts';
import {ManagedAgentDirectory, type ManagedAgentEntry} from '../configuration/managed-agent-directory';
import {kanbanJournalOptions} from './host-policy';
import {KanbanAutomationJournal} from '@nestos/kanban/integration';

const prefix = 'managed-agent:';
const journalFile = kanbanJournalOptions.directory + '/automation.seq';
interface Receipt {definition?: {id?: string; name?: string}; digest?: string; target?: TargetRef}
interface LifecycleCall {id: string; request?: {input?: {request?: {expectedSessionId?: string; expectedTarget?: TargetRef}}}}

export async function initializeManagedAgentDirectory(agentFiles: IFileSystem, systemFiles: IFileSystem,
    accountId: string, readOnly?: boolean): Promise<ManagedAgentDirectory> {
    const directory = new ManagedAgentDirectory(agentFiles, accountId);
    await directory.refresh();
    if (readOnly || directory.migrated() || !await systemFiles.driver.exists(journalFile)) return directory;
    const rows: ManagedAgentEntry[] = [];
    await systemFiles.meta.seq!.walkEntries(journalFile, ({key, value}) => {
        const entry = legacyOwner(key, value);
        if (entry) rows.push(entry);
        return true;
    }, {keyPrefix: prefix});
    await directory.record(rows, true);
    return directory;
}

function legacyOwner(key: string, value: string): ManagedAgentEntry | undefined {
    let receipt: Receipt;
    try {receipt = JSON.parse(value) as Receipt;} catch {return;}
    const id = key.slice(prefix.length);
    const match = /^(?:work|kanban)-([A-Za-z0-9_:-]+)$/.exec(id);
    if (!match || receipt?.definition?.id !== id || !/^[a-f0-9]{64}$/.test(receipt.digest ?? '')) return;
    if (receipt.target && (receipt.target.kind !== 'agent' || receipt.target.id !== id)) return;
    return {id, sessionId: match[1]!, name: typeof receipt.definition.name === 'string' ? receipt.definition.name : id};
}

export async function managedAgentName(directory: ManagedAgentDirectory, fs: IFileSystem, agentId: string, scope: string): Promise<string | undefined> {
    const owner = directory.registeredOwner(agentId);
    if (owner?.accountId === directory.accountId && (owner.sessionId === scope || await authorizedDispatch(fs, scope, agentId))) return owner.name;
}

export async function assertManagedAgentSession(directory: ManagedAgentDirectory, fs: IFileSystem, agentId: string,
    session: {id: string; parentSessionId?: string | null}, ownsCall: (caller: string) => Promise<boolean>,
    hasEnded?: (sessionId: string) => Promise<boolean>): Promise<void> {
    const owner = await directory.owner(agentId);
    if (!owner) return;
    if (owner.accountId === directory.accountId && (owner.ended || await hasEnded?.(owner.sessionId)))
        throw Object.assign(new FSError('EACCES', 'Managed Agent session has ended'), {code: 'MANAGED_AGENT_SESSION_ENDED'});
    if (owner.accountId === directory.accountId && await authorizedSession(fs, owner.sessionId, agentId, session, ownsCall)) return;
    throw Object.assign(new FSError('EACCES', 'Managed Agent belongs to another execution'), {code: 'MANAGED_AGENT_SCOPE_DENIED'});
}

async function authorizedSession(fs: IFileSystem, ownerSession: string, agentId: string, session: {id: string; parentSessionId?: string | null},
    ownsCall: (caller: string) => Promise<boolean>): Promise<boolean> {
    if (ownerSession === session.id || await ownsCall(ownerSession) || await authorizedDispatch(fs, session.id, agentId)) return true;
    const parent = session.parentSessionId;
    return !!parent && parent !== ownerSession && await authorizedDispatch(fs, parent, agentId) && await ownsCall(parent);
}

async function authorizedDispatch(fs: IFileSystem, scope: string, agentId: string): Promise<boolean> {
    if (!await fs.driver.exists(journalFile)) return false;
    const journal = new KanbanAutomationJournal(fs, kanbanJournalOptions);
    const alias = await journal.get<Receipt>(prefix + 'work-' + scope);
    if (alias?.target?.kind === 'agent' && alias.target.id === agentId) return true;
    if (!/-postload-(?:succeeded|failed|cancelled)$/.test(scope)) return false;
    const job = await journal.get<LifecycleCall>('development-lifecycle:' + scope);
    const call = job?.request?.input?.request;
    return job?.id === scope && call?.expectedSessionId === scope && call.expectedTarget?.kind === 'agent' && call.expectedTarget.id === agentId;
}
