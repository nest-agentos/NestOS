import {sha256HexSync} from '@nestos/common';
import type {Kernel, JsonValue} from '@nestos/durable-kernel';
import type {ChatAttachment, ISessionRepository} from '@nestos/llm-session/contracts';
import {FSError} from '@nestos/vfs-core';

type File = Omit<ChatAttachment, 'fileRef'> & {content: {sha256: string; bytes: number}};
type Scope = {kernel: Kernel; repository: ISessionRepository; sessionId: string};
type MaterialDocument = {name: string; text: string; type: string};
type MaterialContinuation = {cursor: string; filters: Record<string, JsonValue>};
type MaterialContents = {documents: MaterialDocument[]; coverage: Record<string, JsonValue>; evidence?: MaterialDocument;
    continuation?: MaterialContinuation};
interface MaterialManifest {
    version: 1;
    materialId: string;
    sourceTool: string;
    requestDigest: string;
    files: File[];
    evidence?: File;
    coverage: Record<string, JsonValue>;
    continuation?: MaterialContinuation;
}
interface MaterialReceipt {manifest: File; sourceTool: string; requestDigest: string}
const MAX_FILES = 8;
const MAX_INPUT_BYTES = 24_576;
const MAX_FILE_BYTES = 8192;
const encoder = new TextEncoder();
const key = (id: string) => 'session.materials.' + id;

export function materialOperation(kind: string, taskId: string, effectId: string): string {
    return kind + '-' + sha256HexSync(JSON.stringify([taskId, effectId])).slice(0, 32);
}

export function materialFiles(records: readonly unknown[], name: string): MaterialDocument[] {
    const files: MaterialDocument[] = [];
    let lines = '', bytes = 0;
    for (const record of records) {
        const line = JSON.stringify(record) + '\n', length = encoder.encode(line).length;
        if (length > MAX_FILE_BYTES) throw new FSError('EINVAL', 'A material record exceeds the per-file budget');
        if (bytes + length > MAX_FILE_BYTES) {
            files.push({name: name + '-' + (files.length + 1) + '.txt', text: lines, type: 'text/plain'});
            lines = '';
            bytes = 0;
        }
        lines += line;
        bytes += length;
    }
    if (lines) files.push({name: name + '-' + (files.length + 1) + '.txt', text: lines, type: 'text/plain'});
    return files;
}

export function materialStorage(scope: Scope) {
    const {kernel, repository, sessionId} = scope;
    const inspect = () => kernel.inspectSession(sessionId);
    const find = async (id: string) => (await (await inspect()).getShared(key(id)))?.value as unknown as MaterialReceipt | undefined;
    return {
        async load(id: string, authorize: (sourceTool: string) => Promise<void>) {
            const receipt = await find(id);
            if (!receipt) throw new FSError('ENOENT', 'Material reference is unavailable in the requesting Session');
            return readManifest(repository, sessionId, id, receipt, authorize);
        },
        async publish(id: string, sourceTool: string, requestDigest: string, signal: AbortSignal,
            authorize: (sourceTool: string) => Promise<void>, produce: () => Promise<MaterialContents>) {
            const existing = await find(id);
            if (existing) return resumeMaterial(repository, sessionId, id, existing, requestDigest, authorize);
            await authorize(sourceTool);
            const contents = await produce();
            const receipt = await writeMaterial(scope, {...contents, id, sourceTool, requestDigest}, signal);
            signal.throwIfAborted();
            await authorize(sourceTool);
            const session = await kernel.openSession(sessionId);
            try {await session.setShared(key(id), json(receipt), {expectedVersion: null});}
            catch (error) {
                const saved = await find(id);
                if (!saved) throw error;
                return resumeMaterial(repository, sessionId, id, saved, requestDigest, authorize);
            }
            return readManifest(repository, sessionId, id, receipt, authorize);
        },
    };
}

async function writeMaterial({repository, sessionId}: Scope,
    input: MaterialContents & {id: string; sourceTool: string; requestDigest: string}, signal: AbortSignal) {
    const {id, sourceTool, requestDigest, documents, coverage, evidence, continuation} = input;
    if (documents.length > MAX_FILES || documents.reduce((sum, file) => sum + encoder.encode(file.text).length, 0) > MAX_INPUT_BYTES) {
        throw new FSError('EINVAL', 'Material exceeds the Session input budget');
    }
    const files = await Promise.all(documents.map(file => storeSessionFile(repository, sessionId, id, file, signal)));
    if (evidence && encoder.encode(evidence.text).length > 512 * 1024) throw new FSError('EFBIG', 'Material evidence exceeds the file budget');
    const evidenceFile = evidence && await storeSessionFile(repository, sessionId, id, evidence, signal);
    const manifest = {version: 1, materialId: id, sourceTool, requestDigest, files, coverage,
        ...(evidenceFile && {evidence: evidenceFile}), ...(continuation && {continuation})} satisfies MaterialManifest;
    const file = await storeSessionFile(repository, sessionId, id, {name: 'manifest.json', text: JSON.stringify(manifest), type: 'application/json'}, signal);
    return {manifest: file, sourceTool, requestDigest} satisfies MaterialReceipt;
}

async function readManifest(repository: ISessionRepository, sessionId: string, id: string, receipt: MaterialReceipt,
    authorize: (sourceTool: string) => Promise<void>) {
    await authorize(receipt.sourceTool);
    const bytes = await readMaterialFile(repository, sessionId, receipt.manifest);
    const manifest = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)) as MaterialManifest;
    if (manifest.version !== 1 || manifest.materialId !== id || manifest.sourceTool !== receipt.sourceTool
        || manifest.requestDigest !== receipt.requestDigest || manifest.files.length > MAX_FILES
        || manifest.files.reduce((sum, file) => sum + file.content.bytes, 0) > MAX_INPUT_BYTES) {
        throw new FSError('EIO', 'Material manifest integrity check failed');
    }
    return {manifest, url: assetUrl(receipt.manifest)};
}

async function resumeMaterial(repository: ISessionRepository, sessionId: string, id: string, receipt: MaterialReceipt,
    requestDigest: string, authorize: (sourceTool: string) => Promise<void>) {
    if (receipt.requestDigest !== requestDigest) throw new FSError('ECONFLICT', 'Material operation identity was reused');
    return readManifest(repository, sessionId, id, receipt, authorize);
}

export async function readMaterialFile(repository: ISessionRepository, sessionId: string, file: File): Promise<ArrayBuffer> {
    const blob = await repository.readSessionAsset(sessionId, file.name);
    if (!blob || blob.size !== file.content.bytes) throw new FSError('ENOENT', 'A material file is missing or has changed');
    const bytes = await blob.arrayBuffer();
    if (sha256HexSync(bytes) !== file.content.sha256) throw new FSError('EIO', 'Material file digest does not match');
    return bytes;
}

export async function storeSessionFile(repository: ISessionRepository, sessionId: string, prefix: string,
    entry: MaterialDocument, signal: AbortSignal): Promise<File> {
    const bytes = encoder.encode(entry.text), sha256 = sha256HexSync(bytes);
    const name = `${prefix}-${sha256.slice(0, 16)}-${entry.name}`;
    signal.throwIfAborted();
    await repository.writeAttachment(sessionId, name, bytes.buffer);
    return {name, type: entry.type, size: bytes.byteLength, content: {bytes: bytes.byteLength, sha256}};
}

export function assetUrl(file: Pick<File, 'name'>): string {return '@asset/' + file.name;}
export function json(value: unknown): JsonValue {return JSON.parse(JSON.stringify(value)) as JsonValue;}
