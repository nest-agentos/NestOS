// @file: kernel-adapters/llm-management/device/vfs-helpers.ts
//
// VFSHelpers — low-level VFS read/write utilities shared across manager classes.

import type { IFileSystem } from '@nestos/vfs-core';
import yaml from 'js-yaml';
import { readConfigText } from '../config-text';

type ConfigValidator<T> = (value: unknown, path: string) => value is T;

export class VFSHelpers {
    constructor(private readonly engine: IFileSystem) {}

    /** Expose the underlying engine for callers that need raw driver access */
    getFileSystem(): IFileSystem {
        return this.engine;
    }

    async readJson<T>(path: string, systemFS?: IFileSystem): Promise<T | null> {
        try {
            const text = await readConfigText(systemFS ?? this.engine, path);
            return text === null ? null : JSON.parse(text) as T;
        } catch { return null; }
    }

    writeJson(path: string, data: unknown, systemFS?: IFileSystem): Promise<void> {
        return this.engineUpsert(path, JSON.stringify(data, null, 2), systemFS);
    }

    async engineUpsert(path: string, content: string, systemFS?: IFileSystem): Promise<void> {
        const fs = systemFS ?? this.engine;
        if (await fs.driver.exists(path)) {
            await fs.driver.writeContent(path, content);
        } else {
            const name = path.substring(path.lastIndexOf('/') + 1);
            const parent = path.substring(0, path.lastIndexOf('/')) || '/';
            await fs.driver.createFile({
                name,
                parentPath: parent,
                content,
                recursive: true,
            });
        }
    }

    /** Load supported YAML/JSON configuration files from a VFS directory. */
    async loadJsonFilesFromDir<T>(dirPath: string, systemFS?: IFileSystem, validate?: ConfigValidator<T>): Promise<T[]> {
        return this.loadFilesFromDir(dirPath, ['.yaml', '.yml', '.json'], systemFS, validate);
    }

    /** Canonical YAML collections do not probe older configuration formats. */
    async loadYamlFilesFromDir<T>(dirPath: string, systemFS?: IFileSystem, validate?: ConfigValidator<T>): Promise<T[]> {
        return this.loadFilesFromDir(dirPath, ['.yaml'], systemFS, validate);
    }

    private async loadFilesFromDir<T>(dirPath: string, extensions: string[], systemFS?: IFileSystem, validate?: ConfigValidator<T>): Promise<T[]> {
        const t0 = performance.now();
        try {
            const fs = systemFS ?? this.engine;
            const children = await fs.driver.getChildren(dirPath, { fields: 'entry' });
            console.log(`[Boot]       loadDir ${dirPath}: ${children.length} entries`);
            const entries = children.values();
            const results: Array<T | null> = [];
            let next = 0;
            // Share one iterator; a slow read occupies only one slot. Assign order before awaiting.
            const read = async () => {
                for (const child of entries) {
                    if (child.type !== 'file' || !extensions.some(extension => child.name.endsWith(extension))) continue;
                    const index = next++;
                    results[index] = await this.readConfigFile<T>(fs, child.path, child.name, validate);
                }
            };
            await Promise.all(Array.from({ length: Math.min(8, children.length) }, read));
            const items = results.filter((item): item is T => item !== null);
            console.log(`[Boot]       loadDir ${dirPath}: ${items.length} loaded in ${(performance.now() - t0).toFixed(0)}ms`);
            return items;
        } catch { return []; }
    }

    private async readConfigFile<T>(fs: IFileSystem, path: string, name: string, validate?: ConfigValidator<T>): Promise<T | null> {
        try {
            const text = await readConfigText(fs, path);
            if (text === null) return null;
            const parsed = name.endsWith('.json') ? JSON.parse(text) : yaml.load(text);
            if (parsed === null || parsed === undefined) {
                console.warn(`[VFSHelpers] loadDir skip empty ${path}`);
                return null;
            }
            if (validate && !validate(parsed, path)) {
                console.warn(`[VFSHelpers] loadDir skip invalid ${path}`);
                return null;
            }
            return parsed as T;
        } catch (error) {
            console.warn(`[VFSHelpers] loadDir skip ${path}:`, error instanceof Error ? error.message : error);
            return null;
        }
    }

}
