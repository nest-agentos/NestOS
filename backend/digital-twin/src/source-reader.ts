import { discoverWorkspaces } from './workspace-catalog';
import { sha256HexSync } from '@nestos/llm-context';
import { FSError, type IFileSystem } from '@nestos/vfs-core';
import { RoundLog, type SessionRepository } from '@nestos/llm-session';
import type { ProjectService } from '@nestos/app-contracts/services';
import { TwinProjectCatalog, documentPath, nodeVersion } from './project-catalog';
import { readHarness, readHarnessWindow, readHarnessProfileWindow, harnessTarget } from './harness-reader';
import type { TwinSourceContent, TwinSourceReader, TwinSourceSpec } from './domain';
import {TWIN_MANAGED_SOURCE_MAX_BYTES} from './chunking';

const MAX_BYTES = 1024 * 1024;
/** Read ordinary project documents and visible conversations through existing application services. */
export class NestosTwinSourceReader implements TwinSourceReader {
    constructor(private readonly fs: IFileSystem, private readonly sessionsRepository: SessionRepository, private readonly projects?: ProjectService,
        private readonly readManagedArtifact?: (target: string) => Promise<TwinSourceContent>) {}
    async discover(active: () => boolean = () => true) {
        if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
        const catalog = await new TwinProjectCatalog(this.projects, this.sessionsRepository).discover(active);
        await discoverWorkspaces(this.fs, catalog, active); return catalog;
    }
    async sessions() { return (await this.sessionsRepository.list()).filter(session => !/^twin-(analysis|collection)-/.test(session.id))
        .map(session => ({ id: session.id, title: session.title })); }

    async read(spec: TwinSourceSpec): Promise<TwinSourceContent> {
        if (!spec || !['file', 'session', 'harness-session', 'managed-artifact'].includes(spec.kind) || typeof spec.target !== 'string' || !spec.target.trim()
            || spec.target.length > 1000 || typeof spec.label !== 'string' || spec.label.length > 200) throw new Error('TWIN_INVALID_SOURCE');
        if (spec.kind === 'managed-artifact') {
            if (!this.readManagedArtifact) throw new Error('TWIN_MANAGED_SOURCE_UNAVAILABLE');
            const content = await this.readManagedArtifact(spec.target);
            if (!content || typeof content.text !== 'string' || new TextEncoder().encode(content.text).length > TWIN_MANAGED_SOURCE_MAX_BYTES
                || !content.nativeIdentity || content.hash !== sha256HexSync(content.text)) throw new Error('TWIN_MANAGED_SOURCE_INVALID');
            return content;
        }
        if (spec.kind === 'harness-session') {
            if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
            return readHarness(this.projects, spec.target);
        }
        if (spec.kind === 'file' && spec.target.startsWith('project://')) return this.projectFile(spec.target);
        return spec.kind === 'file' ? this.file(spec.target) : this.session(spec.target);
    }

    /** Read a bounded head window without enumerating session lists or walking older rounds. */
    async readSessionWindow(id: string, maxRounds: number): Promise<TwinSourceContent & {scannedRounds: number; hasOlder: boolean}> {
        if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 20 || /^twin-(analysis|collection)-/.test(id)) throw new Error('TWIN_SOURCE_LIMIT');
        const manifest = await this.sessionsRepository.getManifest(id), head = manifest.currentHead;
        const log = new RoundLog(this.sessionsRepository, id), texts: string[] = [], seen = new Set<string>();
        let cursor = head, bytes = 0;
        while (cursor && seen.size < maxRounds) {
            if (seen.has(cursor)) throw new Error('TWIN_HISTORY_INCOMPLETE');
            seen.add(cursor);
            const round = await log.readRound(cursor);
            if (!round || round._deleted) throw new Error('TWIN_HISTORY_INCOMPLETE');
            if (['pending', 'running', 'waiting'].includes(round.status)) throw new Error('TWIN_SOURCE_BUSY');
            if (round.exposure && round.exposure !== 'public') throw new Error('TWIN_HISTORY_SCOPE');
            if (round.historyParentIds.length > 1) throw new Error('TWIN_HISTORY_MERGE_UNSUPPORTED');
            const input = publicMessages(round.input).filter(item => typeof item.content === 'string' && item.content.trim());
            const output = publicMessages(round.output).filter(item => typeof item.content === 'string' && item.content.trim());
            if (input.length || output.length) {
                const text = JSON.stringify({id: round.id, time: round.createdAt, input, output});
                bytes += new TextEncoder().encode(text).length + 1;
                if (bytes > 32768) throw new Error('TWIN_SOURCE_LIMIT');
                texts.unshift(text);
            }
            cursor = round.historyParentIds[0] ?? null;
        }
        if (cursor && seen.has(cursor)) throw new Error('TWIN_HISTORY_INCOMPLETE');
        const after = await this.sessionsRepository.getManifest(id);
        if (head !== after.currentHead || manifest.revision !== after.revision || manifest.folder !== after.folder) throw new Error('TWIN_SOURCE_CHANGED');
        const text = texts.join('\n');
        return {text, hash: sha256HexSync(text), nativeIdentity: JSON.stringify([id, manifest.createdAt, maxRounds]), scannedRounds: seen.size, hasOlder: !!cursor};
    }
    async readHarnessWindow(projectId: string, profileId: string, sessionId: string, maxRounds: number, cursor?: string | null): Promise<TwinSourceContent & {scannedRounds: number; hasOlder?: boolean; historyBytes: number; contextBytes: number; cursor: string}> {
        if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
        return readHarnessWindow(this.projects, harnessTarget(projectId, profileId, sessionId), maxRounds, cursor);
    }

    async readHarnessProfileWindow(projectId: string, profileId: string, maxRounds: number, since?: number, cursor?: string | null, excludeTitle?: (title: string) => boolean): Promise<TwinSourceContent & {scannedRounds: number; hasOlder?: boolean; historyBytes: number; contextBytes: number; cursor: string}> {
        if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
        return readHarnessProfileWindow(this.projects, projectId, profileId, maxRounds, since, cursor, excludeTitle);
    }

    async readLocalProjectSessionsWindow(projectId: string, maxRounds: number, since?: number, previousCursor?: string | null, excludeId?: (id: string) => boolean): Promise<TwinSourceContent & {scannedRounds: number; hasOlder: boolean; cursor: string}> {
        if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
        if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 20) throw new Error('TWIN_SOURCE_LIMIT');
        const project = await this.projects.get(projectId);
        const match = previousCursor?.match(/^ts:(\d+):/);
        const cutoff = match ? Number(match[1]) : (since ?? 0);
        const page = await this.sessionsRepository.listSummaryPage(project.path + '/@sessions', {limit: 50});
        const eligible = page.items
            .filter(item => !excludeId?.(item.id) && !/^twin-(analysis|collection)-/.test(item.id) && item.updatedAt > cutoff)
            .sort((a, b) => a.updatedAt - b.updatedAt)
            .slice(-12);
        const nativeIdentity = JSON.stringify([projectId, '*', maxRounds]);
        if (!eligible.length) {
            return {text: '', hash: '', nativeIdentity, cursor: previousCursor ?? `ts:${cutoff}:empty`, scannedRounds: 0, hasOlder: false};
        }
        const entries: string[] = [];
        let latestTs = cutoff, scannedRounds = 0, bytes = 0;
        const encoder = new TextEncoder();
        for (const item of eligible) {
            const win = await this.readSessionWindow(item.id, maxRounds).catch(() => null);
            if (!win || !win.text) continue;
            const entry = JSON.stringify({sessionId: item.id, title: item.title, updatedAt: item.updatedAt, rounds: win.text});
            const len = encoder.encode(entry).length + 1;
            if (bytes + len > 32768) break;
            bytes += len;
            entries.push(entry);
            if (item.updatedAt > latestTs) latestTs = item.updatedAt;
            scannedRounds += win.scannedRounds;
        }
        if (!entries.length) {
            return {text: '', hash: '', nativeIdentity, cursor: previousCursor ?? `ts:${cutoff}:empty`, scannedRounds: 0, hasOlder: false};
        }
        const text = entries.join('\n');
        const hash = sha256HexSync(text);
        return {text, hash, nativeIdentity, cursor: `ts:${latestTs}:${hash.slice(0, 16)}`, scannedRounds, hasOlder: !!page.nextCursor};
    }

    async probe(spec: TwinSourceSpec): Promise<string> {
        if (spec.kind !== 'file') return '';
        if (spec.target.startsWith('project://')) return this.projectFile(spec.target, true).then(value => value.hash);
        validatePath(spec.target);
        const node = await this.fs.driver.getNode(spec.target);
        if (!node) throw new FSError('ENOENT', 'Twin source missing');
        return ''; // Legacy paths retain full checks, including protected ancestors.
    }
    private async projectFile(target: string, probe = false): Promise<TwinSourceContent> {
        if (!this.projects) throw new Error('TWIN_PROJECT_CATALOG_UNAVAILABLE');
        const url = new URL(target), id = decodeURIComponent(url.hostname), path = decodeURIComponent(url.pathname);
        if (!documentPath(path) || path.split('/').some(part => part === '..' || part === '.')) throw new Error('TWIN_SOURCE_SCOPE');
        const project = (await this.projects.list()).find(item => item.project.id === id);
        if (!project) throw new FSError('ENOENT', 'Twin project missing');
        const source = await this.projects.openFiles(project.path);
        try {
            const node = await ordinaryNode(source.fs, path);
            const binding = JSON.stringify([id, project.project.directory, project.project.source, this.projects.remoteMounts?.list(id).map(mount =>
                [mount.at, mount.root, mount.connectionId, mount.serverId, mount.serverProjectId])]);
            if (probe) return { text: '', hash: binding + nodeVersion(node), nativeIdentity: '' };
            const text = await source.fs.driver.readContent(path, { encoding: 'utf-8' });
            const after = await ordinaryNode(source.fs, path);
            if (nodeVersion(node) !== nodeVersion(after)) throw new Error('TWIN_SOURCE_CHANGED');
            if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error('TWIN_SOURCE_LIMIT');
            return { text, hash: sha256HexSync(text), nativeIdentity: JSON.stringify([binding, path, node.createdAt]) };
        } finally { await source.dispose(); }
    }
    private async file(path: string): Promise<TwinSourceContent> {
        validatePath(path);
        const parts = path.split('/').filter(Boolean);
        for (let length = 3; length < parts.length; length++) {
            const parent = await this.fs.driver.getNode('/' + parts.slice(0, length).join('/'));
            if (parent?.metadata.isProtected || parent?.tags.includes('private')) throw new Error('TWIN_PRIVATE_SOURCE');
        }
        const before = await this.fs.driver.getNode(path);
        if (!before) throw new FSError('ENOENT', 'Twin source missing');
        if (before.type !== 'file' || before.metadata.isProtected || before.tags.includes('private')) throw new Error('TWIN_PRIVATE_SOURCE');
        if (before.size > MAX_BYTES) throw new Error('TWIN_SOURCE_LIMIT');
        const text = await this.fs.driver.readContent(path, { encoding: 'utf-8' });
        const after = await this.fs.driver.getNode(path);
        if (!after || after.createdAt !== before.createdAt || after.version !== before.version) throw new Error('TWIN_SOURCE_CHANGED');
        if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error('TWIN_SOURCE_LIMIT');
        return { text, hash: sha256HexSync(text), nativeIdentity: JSON.stringify([path, before.createdAt]) };
    }

    private async session(id: string): Promise<TwinSourceContent> {
        if (/^twin-(analysis|collection)-/.test(id)) throw new Error('TWIN_RECURSIVE_SOURCE');
        const manifest = await this.sessionsRepository.getManifest(id);
        const log = new RoundLog(this.sessionsRepository, id);
        const head = manifest.currentHead;
        const texts = await sessionTexts(log, head);
        if (head !== (await this.sessionsRepository.getManifest(id)).currentHead) throw new Error('TWIN_SOURCE_CHANGED');
        const text = texts.join('\n');
        return { text, hash: sha256HexSync(text), nativeIdentity: JSON.stringify([id, manifest.createdAt]) };
    }
}

function validatePath(path: string): void {
    const parts = path.split('/');
    if (!path.startsWith('/home/admin/') || parts.some(part => part === '.' || part === '..' || part.startsWith('.'))
        || /\/(?:private|agents|skills|flows|chats|sessions|toolbox)(?:\/|$)/i.test(path)
        || !documentPath(path)) throw new Error('TWIN_SOURCE_SCOPE');
}

function publicMessages(messages: Array<{ role: string; content: unknown }>) {
    return messages.filter(message => ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .map(message => ({ role: message.role, content: message.content }));
}

async function sessionTexts(log: RoundLog, head: string | null): Promise<string[]> {
    const texts: string[] = []; let cursor = head, bytes = 0;
    const visited = new Set<string>();
    while (cursor) {
        if (visited.has(cursor) || visited.size >= 2000) throw new Error('TWIN_SOURCE_LIMIT');
        visited.add(cursor);
        const round = await log.readRound(cursor);
        if (!round || round._deleted) throw new Error('TWIN_HISTORY_INCOMPLETE');
        if (['pending', 'running', 'waiting'].includes(round.status)) throw new Error('TWIN_SOURCE_BUSY');
        if (round.exposure && round.exposure !== 'public') throw new Error('TWIN_HISTORY_SCOPE');
        if (round.historyParentIds.length > 1) throw new Error('TWIN_HISTORY_MERGE_UNSUPPORTED');
        const text = JSON.stringify({ id: round.id, time: round.createdAt,
        input: publicMessages(round.input), output: publicMessages(round.output) });
        bytes += new TextEncoder().encode(text).length;
        if (bytes > MAX_BYTES) throw new Error('TWIN_SOURCE_LIMIT');
        texts.unshift(text); cursor = round.historyParentIds[0] ?? null;
    }
    return texts;
}

async function ordinaryNode(fs: IFileSystem, path: string) {
    const parts = path.split('/').filter(Boolean);
    for (let size = 0; size < parts.length; size++) {
        const parent = await fs.driver.getNode('/' + parts.slice(0, size).join('/'));
        if (parent?.metadata.isProtected || parent?.tags.includes('private')) throw new Error('TWIN_PRIVATE_SOURCE');
    }
    const node = await fs.driver.getNode(path);
    if (!node) throw new FSError('ENOENT', 'Twin source missing');
    if (node.type !== 'file' || node.metadata.isProtected || node.tags.includes('private')) throw new Error('TWIN_PRIVATE_SOURCE');
    if (node.size > MAX_BYTES) throw new Error('TWIN_SOURCE_LIMIT');
    return node;
}
