import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { FSError } from '@nestos/vfs-core';
import type {
    SuperadminHostAccountSummary,
    SuperadminHostAuditSummary,
    SuperadminHostBudgetSummary,
    SuperadminHostPort,
} from '@nestos/app-core';
import { writePrivateJSON } from '../storage/private-json';
import type { GlobalModelBudgets } from '../storage/global-model-budgets';
import type { UserModuleGate, UserModulePermissions } from '../storage/user-module-permissions';
import { readAuthActivity } from '../logging/auth-activity';
import type { UserAccounts } from './user-accounts';

const userEntrySchema = z.strictObject({
    activeSchedules: z.number().int().nonnegative(),
    pendingRuns: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
});

const indexSchema = z.strictObject({
    version: z.literal(1),
    users: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), userEntrySchema),
});

type IndexState = z.infer<typeof indexSchema>;

/** Minimal host-level recovery index so multi-user startup wakes only users with active superadmin schedules/runs. */
export class SuperadminScheduleIndex {
    private tail: Promise<unknown> = Promise.resolve();
    private constructor(private readonly file: string, private state: IndexState) {}

    static async open(metaDirectory: string): Promise<SuperadminScheduleIndex> {
        const file = path.join(metaDirectory, 'superadmin-schedule-index.json');
        return new SuperadminScheduleIndex(file, await loadIndex(file));
    }

    usersToRecover(): string[] {
        return Object.entries(this.state.users)
            .filter(([, entry]) => entry.activeSchedules > 0 || entry.pendingRuns > 0)
            .map(([userId]) => userId);
    }

    update(userId: string, activeSchedules: number, pendingRuns: number): Promise<void> {
        const job = this.tail.catch(() => {}).then(async () => {
            const nextUsers = { ...this.state.users };
            if (activeSchedules <= 0 && pendingRuns <= 0) {
                delete nextUsers[userId];
            } else {
                nextUsers[userId] = {
                    activeSchedules: Math.max(0, activeSchedules),
                    pendingRuns: Math.max(0, pendingRuns),
                    updatedAt: Date.now(),
                };
            }
            const next: IndexState = indexSchema.parse({ version: 1, users: nextUsers });
            await writePrivateJSON(this.file, next);
            this.state = next;
        });
        this.tail = job;
        return job.then(() => undefined);
    }
}

async function loadIndex(file: string): Promise<IndexState> {
    try {
        const info = await lstat(file);
        if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) {
            throw new FSError('EACCES', 'Superadmin schedule index must be private');
        }
        return indexSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, users: {} };
        throw error;
    }
}

export interface MultiUserSuperadminHostOptions {
    userId: string;
    logMode?: string;
    auditFile: string;
    enrolledUsers: () => Promise<string[]>;
    modules?: UserModulePermissions;
    gate?: UserModuleGate;
    accounts?: UserAccounts;
    budgets?: GlobalModelBudgets;
    scheduleIndex?: SuperadminScheduleIndex;
    currentCertificate?: string;
}

export function createMultiUserSuperadminHostPort(options: MultiUserSuperadminHostOptions): SuperadminHostPort {
    const isAdmin = options.userId === 'admin';
    return {
        actorId: options.userId,
        isAdmin,
        multiUser: true,
        health: async () => ({
            ready: true,
            mode: options.logMode ?? process.env.NESTOS_HTTPD_MODE ?? 'standalone',
            version: process.env.NESTOS_HTTPD_VERSION,
            serviceId: process.env.NESTOS_HTTPD_SERVICE_ID,
            uptimeMs: Math.round(process.uptime() * 1000),
        }),
        authorizationRevision: () => options.gate?.revision() ?? options.modules?.read(options.userId).revision ?? 0,
        allows: action => options.gate ? options.gate.allows(action) : isAdmin,
        subscribePermissions: options.gate ? listener => options.gate!.subscribe(listener) : undefined,
        listAccounts: async () => buildAccountSummaries(options, isAdmin),
        listModelBudgets: async () => buildBudgetSummaries(options, isAdmin),
        readAuditSummary: async filter => {
            const rows = await readAuthActivity(options.auditFile, {
                failuresOnly: filter?.failuresOnly,
                userId: isAdmin ? filter?.userId : options.userId,
            });
            return rows.slice(0, filter?.limit ?? 100) as SuperadminHostAuditSummary[];
        },
        updateScheduleIndex: options.scheduleIndex
            ? (activeCount, pendingRuns) => options.scheduleIndex!.update(options.userId, activeCount, pendingRuns)
            : undefined,
    };
}

async function buildAccountSummaries(
    options: MultiUserSuperadminHostOptions,
    isAdmin: boolean,
): Promise<SuperadminHostAccountSummary[]> {
    const ids = isAdmin ? await options.enrolledUsers() : [options.userId];
    const overview = options.accounts ? await options.accounts.overview(options.currentCertificate ?? '').catch(() => undefined) : undefined;
    return ids.map(id => {
        const policy = options.modules?.read(id);
        const account = overview?.accounts.find(row => row.userId === id);
        return {
            userId: id,
            active: policy?.active ?? account?.active ?? true,
            certificateCount: account?.certificates.length ?? 0,
            superadminView: policy?.actions['superadmin.view'] ?? (id === 'admin'),
            superadminOperate: policy?.actions['superadmin.operate'] ?? (id === 'admin'),
            revision: policy?.revision ?? 0,
        };
    });
}

async function buildBudgetSummaries(
    options: MultiUserSuperadminHostOptions,
    isAdmin: boolean,
): Promise<SuperadminHostBudgetSummary[]> {
    if (!options.budgets) return [];
    const ids = isAdmin ? await options.enrolledUsers() : [options.userId];
    return ids.map(id => {
        const row = options.budgets!.overview(id, isAdmin);
        return {
            userId: row.userId,
            monthlyTokens: row.monthlyTokens,
            settled: row.settled,
            reserved: row.reserved,
            unknown: row.unknown,
            remaining: row.remaining,
            revision: row.revision,
        };
    });
}
