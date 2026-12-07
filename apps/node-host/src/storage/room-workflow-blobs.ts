import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync} from 'node:fs';
import {open, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {writeTransaction, type WorkflowDatabase} from './room-workflow-schema';

const maximum = 2 * 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function failure(code: string): never {throw Object.assign(new Error(code), {code});}

function syncDirectory(directory: string): void {
    const fd = openSync(directory, 'r');
    try {fsyncSync(fd);} finally {closeSync(fd);}
}

/** File publication and collection contend for the same SQLite write lock. */
export class RoomWorkflowBlobs {
    constructor(private readonly db: WorkflowDatabase, private readonly directory: string) {}

    async write(bytes: Uint8Array): Promise<string> {
        if (bytes.byteLength > maximum) return failure('BLOB_TOO_LARGE');
        const content = Buffer.from(bytes), digest = hash(content);
        const writeId = randomUUID(), temporary = join(this.directory, writeId + '.tmp');
        this.reserve(writeId, digest, content.length);
        const file = await open(temporary, 'wx', 0o600);
        try {
            try {await file.writeFile(content); await file.sync();} finally {await file.close();}
            writeTransaction(this.db, () => this.publish(temporary, digest, writeId));
            return digest;
        } finally {await unlink(temporary).catch(error => {if (error.code !== 'ENOENT') throw error;});}
    }

    private reserve(writeId: string, digest: string, size: number): void {
        writeTransaction(this.db, () => {
            this.db.prepare('INSERT INTO workflow_blobs(digest,size,created_at) VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING')
                .run(digest,size,Date.now());
            this.db.prepare('INSERT INTO blob_writes VALUES (?,?,?)').run(writeId,digest,Date.now()+300_000);
        });
    }

    private publish(temporary: string, digest: string, writeId: string): void {
        if (!this.db.prepare('SELECT 1 FROM blob_writes WHERE write_id=? AND digest=?').get(writeId,digest))
            return failure('BLOB_WRITE_EXPIRED');
        try {linkSync(temporary, join(this.directory, digest));}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
        this.verified(digest);
        syncDirectory(this.directory);
        this.db.prepare('UPDATE workflow_blobs SET ready=1,created_at=? WHERE digest=?').run(Date.now(),digest);
        unlinkSync(temporary);
        this.db.prepare('DELETE FROM blob_writes WHERE write_id=?').run(writeId);
    }

    private verified(digest: string): Buffer {
        if (!/^[a-f0-9]{64}$/.test(digest)) return failure('BLOB_DIGEST_INVALID');
        const fd = openSync(join(this.directory,digest),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size>maximum) return failure('BLOB_DIGEST_MISMATCH');
            const bytes=readFileSync(fd);
            if (hash(bytes)!==digest) return failure('BLOB_DIGEST_MISMATCH');
            return bytes;
        } finally {closeSync(fd);}
    }

    /** Invoked inside the transaction publishing the owner (snapshot, evidence or transcript). */
    attach(owner: string, digest: string): void {
        if (!this.db.prepare('SELECT 1 FROM workflow_blobs WHERE digest=? AND ready=1').get(digest)) return failure('BLOB_MISSING');
        this.db.prepare('INSERT OR IGNORE INTO blob_refs VALUES (?,?)').run(owner, digest);
    }

    readBytes(owner:string,digest:string):Buffer {
        if (!this.db.prepare('SELECT 1 FROM blob_refs WHERE owner_id=? AND digest=?').get(owner,digest)) return failure('BLOB_NOT_REFERENCED');
        return this.verified(digest);
    }

    readJson<T>(owner:string,digest:string):T {
        return JSON.parse(this.readBytes(owner,digest).toString('utf8')) as T;
    }

    fetchBlobLines(owner: string, digest: string, startLine: number, endLine: number, allowShortPage=false) {
        if (!this.db.prepare('SELECT 1 FROM blob_refs WHERE owner_id=? AND digest=?').get(owner,digest)) return failure('BLOB_NOT_REFERENCED');
        const bytes=this.verified(digest);
        let lines:string[];
        try {lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split(/\r\n|\n|\r/);}
        catch {
            const totalLines=Math.ceil(bytes.length/16);
            if (!allowShortPage || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine<1
                || startLine>totalLines || endLine<startLine) return failure('BLOB_BINARY_SOURCE');
            const slice=bytes.subarray((startLine-1)*16,Math.min(endLine,totalLines)*16).toString('hex');
            return {startLine,totalLines,lines:slice.match(/.{1,32}/g) ?? [],encoding:'hex' as const};
        }
        if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
            || startLine < 1 || endLine < startLine || startLine > lines.length || !allowShortPage && endLine > lines.length) return failure('BLOB_LINE_RANGE');
        return {startLine, totalLines: lines.length, lines: lines.slice(startLine - 1, endLine)};
    }

    collect(before: number): number {
        return writeTransaction(this.db, () => {
            const expired=this.db.prepare('SELECT write_id FROM blob_writes WHERE expires_at<? LIMIT 64').all(Date.now()) as {write_id:string}[];
            for (const {write_id} of expired) {
                try {unlinkSync(join(this.directory,write_id+'.tmp'));}
                catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
                this.db.prepare('DELETE FROM blob_writes WHERE write_id=?').run(write_id);
            }
            const obsolete = this.db.prepare(`SELECT digest FROM workflow_blobs WHERE created_at<?
                AND NOT EXISTS (SELECT 1 FROM blob_writes WHERE blob_writes.digest=workflow_blobs.digest)
                AND NOT EXISTS (SELECT 1 FROM blob_refs WHERE blob_refs.digest=workflow_blobs.digest) LIMIT 64`).all(before) as {digest:string}[];
            for (const {digest} of obsolete) {
                try {unlinkSync(join(this.directory, digest));}
                catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
                this.db.prepare('DELETE FROM workflow_blobs WHERE digest=?').run(digest);
            }
            if (obsolete.length) syncDirectory(this.directory);
            return obsolete.length;
        });
    }
}
