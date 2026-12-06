/**
 * @file ui/app-shell/tests/helpers-localfs.ts
 *
 * Test helpers for LocalFS-backed VFS integration tests.
 *
 * LocalFSBackend is used as rootBackend — the simplest setup.
 * VFS creates its system directories (dev/, etc/, module/) inside rootDir,
 * and the 'test' module's real files land at rootDir/module/test/.
 *
 * The helper exposes `moduleDir` (= rootDir/module/test/) for disk assertions
 * so tests check the right physical location.
 *
 * Each fixture owns a temporary filesystem root and a separate SQLite sidecar.
 */

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promises as fsp } from 'node:fs';
import { openLocalFSBackend } from '@nestos/vfsdriver-local';
import { NodeSqliteSidecarDb } from '@nestos/node-host/storage';
import { createVFS } from '@nestos/vfs-core';
import type { IVFSManager, IFileSystem } from '@nestos/vfs-core';
import { onTestFinished } from 'vitest';

// ── Test context ───────────────────────────────────────────────────────────────

export interface LocalTestVFS {
    /** VFS system root — contains dev/, etc/, module/ created by VFSEngine. */
    rootDir:    string;
    /** rootDir/module/test/ — where the 'test' module files actually live on disk. */
    moduleDir:  string;
    /** SQLite + staging + vfs-internal, outside rootDir. */
    sidecarDir: string;
    manager:    IVFSManager;
    fs:         IFileSystem;
    dispose():  Promise<void>;
}

export async function setupLocalVFS(suite: string): Promise<LocalTestVFS> {
    const base = await fsp.mkdtemp(join(tmpdir(), `nestos-localfs-${suite}-`));
    onTestFinished(() => fsp.rm(base, { recursive: true, force: true }));
    const rootDir = join(base, 'data');
    const sidecarDir = join(base, 'sidecar');
    const moduleDir = join(rootDir, 'module', 'test');
    const backend = await openLocalFSBackend({
        rootDir,
        sidecarDir,
        createDb: NodeSqliteSidecarDb.open,
    });
    const { manager } = await createVFS({ rootBackend: backend });
    const fs = await manager.openFileSystem('/module/test');
    return { rootDir, moduleDir, sidecarDir, manager, fs, dispose: () => manager.dispose() };
}

// ── Disk inspection helpers ────────────────────────────────────────────────────

export async function diskExists(base: string, rel: string): Promise<boolean> {
    return fsp.access(join(base, rel)).then(() => true).catch(() => false);
}

export async function diskRead(base: string, rel: string): Promise<string> {
    return fsp.readFile(join(base, rel), 'utf-8');
}

export async function diskList(base: string, rel = '.'): Promise<string[]> {
    return fsp.readdir(join(base, rel)).catch(() => []);
}

export async function diskStat(base: string, rel: string) {
    return fsp.stat(join(base, rel)).catch(() => null);
}

export function text(s: string): ArrayBuffer {
    return new TextEncoder().encode(s).buffer as ArrayBuffer;
}
