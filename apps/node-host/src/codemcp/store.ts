import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import type {CodeMcpAuditEvent, CodeMcpAuditFilter, CodeMcpAuditPage, CodeMcpCommand, CodeMcpCredential, CodeMcpFeature, CodeMcpProject, CodeMcpReceipt, CodeMcpVmmCommand, CodeMcpVmmReceipt} from '@nestos/app-contracts';

type Sql = string | number;
type Statement = {get(...input: Sql[]): unknown; all(...input: Sql[]): unknown[]; run(...input: Sql[]): unknown};
type Database = {exec(sql: string): void; prepare(sql: string): Statement; close(): void};
export class CodeMcpError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}

const schema = `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS project (projectId TEXT PRIMARY KEY COLLATE NOCASE, source TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, enabled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, projectId TEXT NOT NULL, userId TEXT NOT NULL, expiresAt INTEGER NOT NULL, revoked INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS command (id TEXT PRIMARY KEY, inputHash TEXT NOT NULL, receipt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS feature (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL, revision INTEGER NOT NULL);
INSERT OR IGNORE INTO feature VALUES (1,1,1);
CREATE TABLE IF NOT EXISTS vmm_operation (operationId TEXT PRIMARY KEY, action TEXT NOT NULL, state TEXT NOT NULL, code TEXT NOT NULL,
    startedAt INTEGER NOT NULL, finishedAt INTEGER, ip TEXT NOT NULL, userId TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS vmm_single_operation ON vmm_operation(state) WHERE state='running';
CREATE TABLE IF NOT EXISTS audit (sequence INTEGER PRIMARY KEY AUTOINCREMENT, ip TEXT NOT NULL, userId TEXT NOT NULL, projectId TEXT NOT NULL, operation TEXT NOT NULL,
    stage TEXT NOT NULL, result TEXT NOT NULL, code TEXT NOT NULL, durationMs INTEGER NOT NULL, time INTEGER NOT NULL, requestId TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_ip ON audit(ip, sequence DESC);`;
type AuditInput = Omit<CodeMcpAuditEvent, 'sequence' | 'time'>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class CodeMcpStore {
    private constructor(private readonly db: Database) {}
    static async open(directory: string) {
        const name = join(directory, 'codemcp.sqlite');
        const file = await open(name, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
        try {
            const info = await file.stat();
            if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error('Unsafe CodeMCP database');
        } finally { await file.close(); }
        const sqlite = 'node:sqlite';
        const {DatabaseSync} = await import(sqlite) as {DatabaseSync: new (name: string) => Database};
        const db = new DatabaseSync(name);
        try { db.exec(schema); return new CodeMcpStore(db); }
        catch (error) { db.close(); throw error; }
    }
    close() { this.db.close(); }
    feature(): CodeMcpFeature {
        const row = this.db.prepare('SELECT enabled,revision FROM feature WHERE id=1').get() as {enabled: number; revision: number};
        return {enabled: Boolean(row.enabled), revision: row.revision};
    }
    projects() { return this.db.prepare('SELECT * FROM project ORDER BY projectId').all() as CodeMcpProject[]; }
    credentials() { return this.db.prepare('SELECT id,projectId,userId,expiresAt,revoked FROM credential ORDER BY expiresAt DESC').all() as CodeMcpCredential[]; }
    grant(token: string, projectId: string) {
        return this.db.prepare(`SELECT c.id,c.userId,p.projectId,p.source,p.revision,f.revision AS featureRevision FROM credential c
            JOIN project p ON p.projectId=c.projectId JOIN feature f ON f.id=1
            WHERE c.digest=? AND c.projectId=? AND c.expiresAt>? AND c.revoked=0 AND p.enabled=1 AND f.enabled=1`).get(hash(token), projectId, Date.now()) as
            {id: string; userId: string; projectId: string; source: string; revision: number; featureRevision: number} | undefined;
    }
    private transaction<T>(run: () => T): T {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const receipt = run();
            this.db.exec('COMMIT');
            return receipt;
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
    command(command: CodeMcpCommand, audit: AuditInput): CodeMcpReceipt {
        return this.transaction(() => this.applyCommand(command, audit));
    }
    private applyCommand(command: CodeMcpCommand, audit: AuditInput): CodeMcpReceipt {
        const inputHash = hash(JSON.stringify(command));
        const old = this.db.prepare('SELECT inputHash,receipt FROM command WHERE id=?').get(command.operationId) as {inputHash: string; receipt: string} | undefined;
        if (old) {
            if (old.inputHash !== inputHash) throw new CodeMcpError(409, 'OPERATION_ID_CONFLICT');
            return {...JSON.parse(old.receipt), replayed: true};
        }
        const {token, ...receipt} = this.change(command);
        this.db.prepare('INSERT INTO command VALUES (?,?,?)').run(command.operationId, inputHash, JSON.stringify(receipt));
        this.record(audit);
        return token ? {...receipt, token} : receipt;
    }
    private change(command: CodeMcpCommand): CodeMcpReceipt {
        if (command.action === 'feature') {
            const feature = this.feature();
            if (feature.revision !== command.expectedRevision) throw new CodeMcpError(409, 'REVISION_CHANGED');
            const revision = feature.revision + 1;
            this.db.prepare('UPDATE feature SET enabled=?,revision=? WHERE id=1').run(Number(command.enabled), revision);
            return {operationId: command.operationId, revision};
        }
        if (command.action === 'revoke') {
            if (!this.db.prepare('SELECT id FROM credential WHERE id=?').get(command.id)) throw new CodeMcpError(404, 'CREDENTIAL_NOT_FOUND');
            this.db.prepare('UPDATE credential SET revoked=1 WHERE id=?').run(command.id);
            return {operationId: command.operationId, id: command.id};
        }
        const project = this.db.prepare('SELECT * FROM project WHERE projectId=?').get(command.projectId) as CodeMcpProject | undefined;
        if ((project?.revision ?? 0) !== command.expectedRevision) throw new CodeMcpError(409, 'REVISION_CHANGED');
        return command.action === 'bind' ? this.bind(command, project) : this.issue(command, project);
    }
    private bind(command: Extract<CodeMcpCommand, {action: 'bind'}>, project?: CodeMcpProject): CodeMcpReceipt {
        if (project && project.source !== command.source) throw new CodeMcpError(409, 'SOURCE_IMMUTABLE');
        const projectId = project?.projectId ?? command.projectId;
        const existing = this.db.prepare('SELECT projectId FROM project WHERE source=?').get(command.source) as {projectId: string} | undefined;
        if (existing && existing.projectId !== projectId) throw new CodeMcpError(409, 'SOURCE_ALREADY_BOUND');
        const revision = command.expectedRevision + 1;
        this.db.prepare(`INSERT INTO project VALUES (?,?,?,?) ON CONFLICT(projectId) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled`)
            .run(projectId, command.source, revision, Number(command.enabled));
        if (!command.enabled) this.db.prepare('UPDATE credential SET revoked=1 WHERE projectId=?').run(projectId);
        return {operationId: command.operationId, revision};
    }
    private issue(command: Extract<CodeMcpCommand, {action: 'issue'}>, project?: CodeMcpProject): CodeMcpReceipt {
        if (!project?.enabled) throw new CodeMcpError(403, 'PROJECT_DISABLED');
        const token = randomBytes(32).toString('base64url'), id = randomUUID();
        const expiresAt = Date.now() + (command.expiresInDays ?? 30) * 86_400_000;
        this.db.prepare('INSERT INTO credential VALUES (?,?,?,?,0,?)').run(id, project.projectId, command.userId, expiresAt, hash(token));
        return {operationId: command.operationId, id, token};
    }
    record(row: AuditInput) {
        this.db.prepare(`INSERT INTO audit (ip,userId,projectId,operation,stage,result,code,durationMs,time,requestId)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(row.ip, row.userId, row.projectId, row.operation, row.stage, row.result, row.code, row.durationMs, Date.now(), row.requestId);
    }
    trim() {
        this.db.prepare(`DELETE FROM audit WHERE time < ? OR sequence <= (SELECT COALESCE(MAX(sequence),0) - 25000 FROM audit)`).run(Date.now() - 14 * 86_400_000);
    }
    recent({ip, before: cursor, water, projectId, result, from, to}: CodeMcpAuditFilter): CodeMcpAuditPage {
        const ceiling = water ?? (this.db.prepare('SELECT COALESCE(MAX(sequence),0) AS ceiling FROM audit').get() as {ceiling: number}).ceiling;
        const before = cursor ?? ceiling + 1;
        const scope = `sequence<=? AND (?='' OR projectId=?) AND (?='' OR result=?) AND time BETWEEN ? AND ?`;
        const args = [ceiling, projectId ?? '', projectId ?? '', result ?? '', result ?? '', from ?? 0, to ?? Number.MAX_SAFE_INTEGER];
        const rows = this.db.prepare(`SELECT ip,MAX(sequence) AS max FROM audit WHERE ${scope} AND (?='' OR ip=?) GROUP BY ip
            HAVING (?<>'' OR MAX(sequence)<?) ORDER BY max DESC LIMIT 21`).all(...args, ip ?? '', ip ?? '', ip ?? '', before) as {ip: string; max: number}[];
        const limit = ip ? 20 : 5;
        const recent = this.db.prepare(`SELECT * FROM audit WHERE ${scope} AND ip=? AND sequence<? ORDER BY sequence DESC LIMIT ?`);
        const groups = rows.slice(0, 20).map(row => ({ip: row.ip, recent: recent.all(...args, row.ip, ip ? before : row.max + 1, limit + Number(!!ip)) as CodeMcpAuditEvent[]}));
        const next = ip ? groups[0]?.recent.length > limit ? groups[0].recent[limit - 1].sequence : undefined : rows.length > 20 ? rows[19].max : undefined;
        if (ip && groups[0]) groups[0].recent = groups[0].recent.slice(0, limit);
        return {groups, next, water: ceiling};
    }
    vmmOperation(id?: string): CodeMcpVmmReceipt | undefined {
        const fields = 'operationId,action,state,code,startedAt,finishedAt';
        return (id ? this.db.prepare(`SELECT ${fields} FROM vmm_operation WHERE operationId=?`).get(id)
            : this.db.prepare(`SELECT ${fields} FROM vmm_operation ORDER BY rowid DESC LIMIT 1`).get()) as CodeMcpVmmReceipt | undefined;
    }
    startVmm(command: CodeMcpVmmCommand, audit: AuditInput) {
        return this.transaction(() => {
            const previous = this.vmmOperation(command.operationId);
            if (previous) {
                if (previous.action !== command.action) throw new CodeMcpError(409, 'OPERATION_ID_CONFLICT');
                return {receipt: previous, created: false};
            }
            if (this.db.prepare("SELECT 1 FROM vmm_operation WHERE state='running'").get()) throw new CodeMcpError(409, 'VMM_OPERATION_IN_PROGRESS');
            const receipt: CodeMcpVmmReceipt = {...command, state: 'running', code: 'VMM_STARTED', startedAt: Date.now()};
            this.db.prepare('INSERT INTO vmm_operation VALUES (?,?,?,?,?,NULL,?,?)')
                .run(command.operationId, command.action, receipt.state, receipt.code, receipt.startedAt, audit.ip, audit.userId);
            this.record({...audit, stage: 'admission', result: 'accepted', code: receipt.code});
            return {receipt, created: true};
        });
    }
    finishVmm(operationId: string, state: Exclude<CodeMcpVmmReceipt['state'], 'running'>, code: string) {
        return this.transaction(() => {
            const row = this.db.prepare("SELECT * FROM vmm_operation WHERE operationId=? AND state='running'").get(operationId) as
                (CodeMcpVmmReceipt & Pick<AuditInput, 'ip' | 'userId'>) | undefined;
            if (!row) return;
            const now = Date.now();
            this.db.prepare('UPDATE vmm_operation SET state=?,code=?,finishedAt=? WHERE operationId=?').run(state, code, now, operationId);
            const event: AuditInput = {ip: row.ip, userId: row.userId, projectId: '', requestId: operationId, operation: 'vmm.' + row.action,
                stage: 'execution', result: state === 'succeeded' ? 'success' : state === 'failed' ? 'error' : 'unknown', code, durationMs: now - row.startedAt};
            this.record(event);
            return event;
        });
    }
}
