import {createHash} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {parseUniqueJSON} from '../runtime/strict-json';
import {writePrivateJSON} from '../storage/private-json';
import {userModulesCatalog} from '../storage/user-module-permissions';
import {authFailure, readPrivate, type AuthPaths} from './auth-root';
import {parseEnrollments, loadCertificates} from './certificates';
import {accountsCatalog} from './user-accounts';

export interface AuthMigration extends AuthPaths {
    certDir: string;
    mapping?: string;
    certificateClients?: () => Promise<unknown>;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? 'missing').digest('hex');
const grantsSchema = z.strictObject({version: z.literal(1), grants: z.array(z.looseObject({
    id: z.uuid(), policyRevision: z.literal(1).optional(), revokedAt: z.int().nonnegative().optional(),
})).max(64000)});
const backupSchema = z.strictObject({version: z.literal(1), originalModules: userModulesCatalog.nullable(),
    previousClients: z.unknown(), nextClients: z.unknown(), accountsDigest: z.string(), nextModulesDigest: z.string()});

function locations(input: AuthMigration) {
    const directory = path.join(input.root, '_meta', 'user-permissions');
    return {modules: path.join(directory, 'user-modules.json'), grants: path.join(directory, 'mcp-grants.json'),
        clients: path.join(input.certDir, 'clients.json'), accounts: path.join(directory, 'accounts.json'),
        backup: path.join(input.root, '_meta', 'http-auth-migration-v1.json')};
}

async function read(file: string): Promise<unknown> {
    const json = await readPrivate(file);
    if (json === undefined) return;
    try {return parseUniqueJSON(json);}
    catch {authFailure('HTTP_AUTH_JSON_INVALID');}
}

async function clientsFor(input: AuthMigration) {
    const saved = input.certificateClients ? await input.certificateClients() : await read(locations(input).clients);
    const legacy = Array.isArray(saved);
    if (legacy && new Set(saved).size !== saved.length) authFailure('CLIENT_POLICY_DUPLICATE');
    if (legacy && !input.mapping) authFailure('CLIENT_POLICY_MAPPING_REQUIRED');
    const next = input.mapping ? await read(input.mapping) : saved;
    const entries = parseEnrollments(next);
    if (legacy) {
        const allowed = new Set(saved);
        if (entries.length !== saved.length || entries.some(([fp]) => !allowed.has(fp))) authFailure('CLIENT_POLICY_MAPPING_CONFLICT');
    } else if (input.mapping && digest(next) !== digest(saved)) authFailure('CLIENT_POLICY_MAPPING_CONFLICT');
    await loadCertificates(input.certDir, async () => next);
    return {saved, next, legacy, entries};
}

function checkAccounts(raw: unknown, entries: [string, string][]) {
    if (raw === undefined) return;
    const accounts = accountsCatalog.parse(raw);
    for (const [fp, owner] of entries) {
        const prior = accounts.certificates[fp];
        if ((prior && prior.userId !== owner) || accounts.accounts[owner] === 'deleted') authFailure('CLIENT_POLICY_MAPPING_CONFLICT');
    }
}

function preparePolicies(raw: unknown) {
    if (raw === undefined) return {previous: null, next: null, changed: 0};
    const previous = userModulesCatalog.parse(raw);
    if (new Set(previous.users.map(row => row.userId)).size !== previous.users.length) authFailure('USER_POLICY_DUPLICATE');
    let changed = 0;
    const users = previous.users.map(row => {
        if (row.actions['mcp.use'] !== undefined || row.userId === 'admin') return row;
        changed++;
        return {...row, actions: {...row.actions, 'mcp.use': false}};
    });
    return {previous, next: userModulesCatalog.parse({...previous, users}), changed};
}

function grantsFor(raw: unknown) {
    if (raw === undefined) return {changed: 0, next: undefined};
    const saved = grantsSchema.parse(raw);
    if (new Set(saved.grants.map(row => row.id)).size !== saved.grants.length) authFailure('HTTP_GRANT_DUPLICATE');
    let changed = 0;
    const now = Date.now();
    const grants = saved.grants.map(row => {
        if (row.revokedAt !== undefined || row.policyRevision !== undefined) return row;
        changed++;
        return {...row, revokedAt: now};
    });
    return {changed, next: {...saved, grants}};
}

async function inspect(input: AuthMigration) {
    const files = locations(input);
    const [clients, rawModules, accounts, rawGrants] = await Promise.all([
        clientsFor(input), read(files.modules), read(files.accounts), read(files.grants)]);
    checkAccounts(accounts, clients.entries);
    const modules = preparePolicies(rawModules), grants = grantsFor(rawGrants);
    const summary = {certificates: clients.entries.length, userPolicies: modules.changed, obsoleteGrants: grants.changed,
        legacyClients: clients.legacy, changes: Number(clients.legacy) + modules.changed + grants.changed};
    return {clients, modules, grants, summary, accountsDigest: digest(accounts), originalGrants: digest(rawGrants)};
}

type Plan = Awaited<ReturnType<typeof inspect>>;

async function saveBackup(input: AuthMigration, plan: Plan) {
    const file = locations(input).backup, stored = await read(file);
    const next = {version: 1, originalModules: plan.modules.previous, previousClients: plan.clients.saved, nextClients: plan.clients.next,
        accountsDigest: plan.accountsDigest, nextModulesDigest: digest(plan.modules.next)};
    if (stored === undefined) return writePrivateJSON(file, next);
    const existing = backupSchema.parse(stored);
    if (existing.accountsDigest !== next.accountsDigest || existing.nextModulesDigest !== next.nextModulesDigest ||
        digest(existing.nextClients) !== digest(next.nextClients)) authFailure('HTTP_AUTH_BACKUP_CONFLICT');
}

async function commit(input: AuthMigration, plan: Plan) {
    const files = locations(input);
    await saveBackup(input, plan);
    const latest = await inspect(input);
    if (latest.accountsDigest !== plan.accountsDigest || latest.originalGrants !== plan.originalGrants ||
        digest(latest.clients) !== digest(plan.clients) || digest(latest.modules) !== digest(plan.modules)) authFailure('HTTP_AUTH_CONFLICT');
    if (plan.grants.changed) await writePrivateJSON(files.grants, plan.grants.next);
    if (plan.modules.changed) await writePrivateJSON(files.modules, plan.modules.next);
    if (plan.clients.legacy) await writePrivateJSON(files.clients, plan.clients.next);
    if ((await inspect(input)).summary.changes) authFailure('HTTP_AUTH_WRITE_UNVERIFIED');
}

/** Roll back only the module schema. Never reactivate legacy administrator arrays or restore token state. */
async function rollback(input: AuthMigration, plan: Plan) {
    const files = locations(input), backup = backupSchema.parse(await read(files.backup));
    if (plan.accountsDigest !== backup.accountsDigest || digest(plan.clients.saved) !== digest(backup.nextClients))
        authFailure('HTTP_AUTH_ROLLBACK_CONFLICT');
    if (digest(plan.modules.previous) === digest(backup.originalModules)) return;
    if (digest(plan.modules.previous) !== backup.nextModulesDigest || !backup.originalModules)
        authFailure('HTTP_AUTH_ROLLBACK_CONFLICT');
    await writePrivateJSON(files.modules, backup.originalModules);
}

export async function migrateAuth(input: AuthMigration, action: 'plan'|'apply'|'check'|'rollback') {
    const plan = await inspect(input);
    if (action === 'check' && plan.summary.changes) authFailure('HTTP_AUTH_MIGRATION_REQUIRED');
    if (action === 'apply' && plan.summary.changes) await commit(input, plan);
    if (action === 'rollback') await rollback(input, plan);
    return plan.summary;
}
