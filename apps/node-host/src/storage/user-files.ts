import {PathChecks, type PathProbes} from './path-checks';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {FSError, type StoragePageQuery} from '@nestos/vfs-core';
import type {DirectoryNamePage, FilePatchOptions, FileWriteOptions, IFsOps, StatResult} from '@nestos/vfsdriver-local';
import {NodeFsOps} from '@nestos/vfsdriver-local/node';
import {within} from '../runtime/paths';

/** Keep logical record keys unchanged while user documents live directly in the portable home. */
export class UserFiles implements IFsOps {
    private readonly checks = new PathChecks();
    private readonly nodeFiles = new NodeFsOps();
    constructor(private readonly state: string, private readonly home: string, private readonly strictPathChecks = true) {}
    private target(value: string): string {
        const prefix = path.join(this.state, 'home', 'admin');
        const document = within(prefix, value);
        const result = document ? path.join(this.home, path.relative(prefix, value)) : value;
        if (document && within(path.join(this.home, '.nestos'), result)) throw new FSError('EACCES', 'User internals are private');
        if (!within(this.home, result)) throw new FSError('EACCES', 'User storage path escaped its bundle');
        return result;
    }
    private async resolve(value: string): Promise<string> {
        const target = this.target(value);
        if (this.strictPathChecks) await this.checks.check(this.home, target);
        return target;
    }
    async fileRevision(value: string): Promise<string | null> {
        return this.nodeFiles.fileRevision(await this.resolve(value));
    }
    async statWithRevision(value: string): Promise<StatResult | null> {
        return this.nodeFiles.statWithRevision(await this.resolve(value));
    }
    async readFileVersion(value: string, offset?: number, length?: number) {
        return this.nodeFiles.readFileVersion(await this.resolve(value), offset, length);
    }
    async readFile(value: string): Promise<ArrayBuffer | null> {
        return this.nodeFiles.readFile(await this.resolve(value));
    }
    async readFileRange(value: string, offset: number, length: number): Promise<ArrayBuffer | null> {
        return this.nodeFiles.readFileRange(await this.resolve(value), offset, length);
    }
    private async writePaths(value: string, {stagingDir}: FileWriteOptions) {
        return Promise.all([this.resolve(value), stagingDir ? this.resolve(stagingDir) : undefined]);
    }
    async stageFilePatch(value: string, content: Uint8Array, options: FilePatchOptions) {
        const [target, stagingDir] = await this.writePaths(value, options);
        return this.nodeFiles.stageFilePatch(target, content, {...options, stagingDir, fileMode: 0o600});
    }
    async writeFile(value: string, data: ArrayBuffer, options: FileWriteOptions = {}): Promise<void> {
        const [target, stagingDir] = await this.writePaths(value, options);
        await this.nodeFiles.writeFile(target, data, {stagingDir, fileMode: 0o600, directoryMode: 0o700});
    }
    async appendFile(value: string, data: ArrayBuffer): Promise<void> {await fs.appendFile(await this.resolve(value), Buffer.from(data), {mode: 0o600});}
    stat(value: string): Promise<StatResult | null> {return this.statChecked(value);}
    private async statChecked(value: string, probes?: PathProbes): Promise<StatResult | null> {
        try {
            const target = this.target(value);
            const info = await (this.strictPathChecks ? this.checks.check(this.home, target, probes) : this.checks.probe(target, probes));
            return info ? NodeFsOps.statResult(info) : null;
        } catch (error) {if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; throw error;}
    }
    async statMany(values: string[]): Promise<Array<StatResult | null>> {
        const result: Array<StatResult | null> = [];
        for (let start = 0; start < values.length; start += 64) {
            const probes: PathProbes = new Map();
            const page = values.slice(start, start + 64).map(value => this.statChecked(value, probes));
            for (const row of await Promise.allSettled(page)) {
                if (row.status === 'rejected') throw row.reason;
                result.push(row.value);
            }
        }
        return result;
    }
    async readDirPage(value: string, options: StoragePageQuery): Promise<DirectoryNamePage> {
        const target = await this.resolve(value);
        return this.nodeFiles.readDirPage(target, options, name => target !== this.home || name !== '.nestos');
    }
    async readDir(value: string) {
        const target = await this.resolve(value);
        try {return (await fs.readdir(target, {withFileTypes: true})).filter(entry => target !== this.home || entry.name !== '.nestos')
            .map(entry => ({name: entry.name, isDirectory: entry.isDirectory()}));}
        catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error;}
    }
    async mkdir(value: string): Promise<void> {await fs.mkdir(await this.resolve(value), {recursive: true, mode: 0o700});}
    async rename(from: string, to: string): Promise<void> {
        const source = await this.resolve(from), target = await this.resolve(to);
        if (source === this.home || source === this.state || target === this.home || target === this.state) throw new FSError('EACCES', 'Cannot move storage roots');
        await fs.rename(source, target);
    }
    async unlink(value: string): Promise<void> {await fs.unlink(await this.resolve(value)).catch(error => {if (error.code !== 'ENOENT') throw error;});}
    async rmdir(value: string): Promise<void> {
        const target = await this.resolve(value);
        if (target === this.home || target === this.state) throw new FSError('EACCES', 'Cannot remove storage roots');
        await this.nodeFiles.rmdir(target);
    }
    async exists(value: string): Promise<boolean> {return Boolean(await this.stat(value));}
}
