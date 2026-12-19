import {recordBatch} from './record-flow';
import {instrumentSql} from './profile-sql';
import { performance } from 'node:perf_hooks';
import { SqliteSidecarDb, type RowDatabase } from '@nestos/vfsdriver-local';
import { storageStartupError } from './startup-error';

type DatabaseSync = RowDatabase & { close(): void };
type DatabaseSyncConstructor = new (path: string) => DatabaseSync;

export class NodeSqliteSidecarDb extends SqliteSidecarDb {
    private constructor(db: DatabaseSync) { super(instrumentSql(db), 'full'); }

    override async getRecordFieldsMany(points:readonly {path:string;field:string}[]){
        const values=await super.getRecordFieldsMany(points);
        recordBatch(points,values);
        return values;
    }

    static async open(filePath: string): Promise<NodeSqliteSidecarDb> {
        assertNodeVersion();
        const moduleName = 'node:sqlite';
        const sqlite = await import(moduleName) as unknown as { DatabaseSync: DatabaseSyncConstructor };
        const started = performance.now();
        try {
            return new NodeSqliteSidecarDb(new sqlite.DatabaseSync(filePath));
        } catch (error) {
            throw await storageStartupError(error, filePath, 'storage.sidecar.initialize', started);
        }
    }
}

function assertNodeVersion(): void {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) {
        throw new Error(`NestOS HTTP app requires Node.js >=22.13 for node:sqlite; current ${process.versions.node}`);
    }
}
