import {lstat, open} from 'node:fs/promises';
import path from 'node:path';
import {FSError} from '@nestos/vfs-core';
interface PasswordDatabase {
    exec(sql: string): void;
    prepare(sql: string): {all(): unknown[]; run(...parameters: Array<string | number>): unknown};
    close(): void;
}

export interface StoredPasswordSession {
    id: string;
    userId: string;
    credential: string;
    expires: number;
}

export class PasswordSessionStore {
    private constructor(private readonly db: PasswordDatabase) {}

    static async open(directory: string) {
        const file = path.join(directory, 'password-sessions.sqlite');
        try {await (await open(file, 'wx', 0o600)).close();}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
        const info = await lstat(file);
        if (!info.isFile() || process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
            throw new FSError('EACCES', 'Password session storage must be private');
        const sqlite = 'node:sqlite';
        const {DatabaseSync} = await import(sqlite) as {DatabaseSync: new (file: string) => PasswordDatabase};
        const db = new DatabaseSync(file);
        try {
            db.exec(`PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS password_session (
                    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, credential TEXT NOT NULL, expires INTEGER NOT NULL
                ) STRICT;`);
            return new PasswordSessionStore(db);
        } catch (error) {db.close(); throw error;}
    }

    read(now: number): StoredPasswordSession[] {
        this.removeExpired(now);
        return this.db.prepare('SELECT id, user_id AS userId, credential, expires FROM password_session').all() as StoredPasswordSession[];
    }

    insert(session: StoredPasswordSession): void {
        this.db.prepare('INSERT INTO password_session (id,user_id,credential,expires) VALUES (?,?,?,?)')
            .run(session.id, session.userId, session.credential, session.expires);
    }

    remove(id: string): void {this.db.prepare('DELETE FROM password_session WHERE id=?').run(id);}
    removeUser(id: string): void {this.db.prepare('DELETE FROM password_session WHERE user_id=?').run(id);}
    removeExpired(now: number): void {this.db.prepare('DELETE FROM password_session WHERE expires<=?').run(now);}
    close(): void {this.db.close();}
}
