import {randomUUID} from 'node:crypto';
import {diagnosticContext} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import {z} from 'zod';
import type {LLMDeviceDriver} from '@nestos/kernel-adapters/llm/core';
import type {AuditPort} from '../logging/audit-log';
import type {GlobalModelBudgets} from '../storage/global-model-budgets';
import {billedHarnesses, type HarnessBudgetScope} from '../storage/harness-model-budgets';
import type {UserPermissionsApi} from './user-permissions-api';
import {json, readJson} from './http-response';
import {userErrorCode} from './user-application';

const userId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const base = z.object({userId});
const whole = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const nativeTarget = base.extend({
    vmId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    harness: z.enum(billedHarnesses),
});
type VmmForUser = (userId: string) => string | undefined;
type StopHarness = (scope: HarnessBudgetScope, period: string, operationId: string) => Promise<void>;
const command = z.discriminatedUnion('action', [
    base.extend({action: z.literal('save'), expectedRevision: whole,
        allowedConnectionIds: z.array(z.string().min(1).max(256)).max(500).nullable(), monthlyTokens: whole.nullable(), monthlyUsdMicros: whole.nullable().optional()}).strict(),
    base.extend({action: z.literal('reconcile'), requestId: z.string().min(1).max(512), actualTokens: whole, actualUsdMicros: whole.optional()}).strict(),
    nativeTarget.extend({action: z.literal('saveHarness'), expectedRevision: whole, monthlyUsdMicros: whole.nullable()}).strict(),
    nativeTarget.extend({action: z.literal('settleHarness'), receiptId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/),
        period: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/), actualUsdMicros: whole}).strict(),
]);

export function globalModelBudgetsApi(budgets: GlobalModelBudgets, audit: AuditPort, enrolled: () => Promise<string[]>,
    admin: () => Promise<LLMDeviceDriver>, vmmForUser: VmmForUser, stopHarness: StopHarness): UserPermissionsApi {
    return async (request, response, actor, authorize) => {
        const operation = request.method === 'GET' ? 'model.global.read' : 'model.global.change';
        const operationId = randomUUID(), started = Date.now();
        let stage = 'authorize';
        const report = (result: string, code?: string) => audit.write({...diagnosticContext(), event: operation, operation,
            operationId, userId: actor, stage, result, code, durationMs: Date.now() - started});
        try {
            if (!await authorize()) throw new FSError('EACCES', 'Model account changed; reload');
            if (request.method === 'GET') {
                stage = 'read'; const result = await overview(request.url, actor, budgets, enrolled, admin, vmmForUser);
                report('success'); json(response, 200, result); return;
            }
            if (actor !== 'admin') throw new FSError('EACCES', 'Model policy requires a NestOS administrator');
            if (request.method !== 'POST') throw new FSError('EINVAL', 'Model policy requires GET or POST');
            stage = 'validate'; const parsed = command.safeParse(await readJson(request));
            if (!parsed.success) throw new FSError('EINVAL', 'Invalid model policy');
            const input = parsed.data;
            stage = 'commit'; const result = await apply(input, budgets, enrolled, admin, authorize, vmmForUser);
            report('success'); json(response, 200, result);
            if ('vmId' in input) {
                const row = result.harnesses.find(item => item.harness === input.harness);
                if (row?.blockedUntil) void stopHarness(row, row.period, operationId);
            }
        } catch (error) {report('failure', userErrorCode(error, 'MODEL_POLICY_FAILED')); throw error;}
    };
}

function usagePage(params: URLSearchParams, target: string, budgets: GlobalModelBudgets) {
    const from = params.get('from') ?? '', to = params.get('to') ?? '';
    const offset = Number(params.get('offset'));
    const valid = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))
        && new Date(day).toISOString().slice(0, 10) === day;
    const span = Date.parse(to) - Date.parse(from);
    if (!valid(from) || !valid(to) || span < 0 || span >= 32 * 86400000 || !Number.isSafeInteger(offset) || offset < 0)
        throw new FSError('EINVAL', 'Invalid usage range');
    return budgets.usagePage(target, from, to, offset);
}

function managedUsage(budgets: GlobalModelBudgets, users: string[], vmmForUser: VmmForUser, now: Date) {
    const targets = users.flatMap(userId => {
        const vmId = vmmForUser(userId);
        return vmId ? [{userId, vmId}] : [];
    });
    const harnessUsage = budgets.harnesses.summaries(targets, now);
    return harnessUsage.length ? {harnessUsage} : {};
}

async function overview(url: string | undefined, actor: string, budgets: GlobalModelBudgets, enrolled: () => Promise<string[]>,
    admin: () => Promise<LLMDeviceDriver>, vmmForUser: VmmForUser) {
    const params = new URL(url ?? '/', 'https://localhost').searchParams;
    const target = params.get('userId') ?? actor;
    if (params.get('scope') === 'self') {
        if (target !== actor) throw new FSError('EACCES', 'Unknown model account');
        return policyWithHarnesses(budgets, actor, vmmForUser);
    }
    if (!userId.safeParse(target).success || actor !== 'admin' && target !== actor) throw new FSError('EACCES', 'Unknown model account');
    if (params.get('scope') === 'usage') {
        if (target !== actor && !(await enrolled()).includes(target)) throw new FSError('ENOENT', 'Unknown model account');
        return usagePage(params, target, budgets);
    }
    if (actor !== 'admin' || params.get('scope') === 'summary') {
        const users = actor === 'admin' ? await enrolled() : undefined;
        const now = new Date(), policy = policyWithHarnesses(budgets, actor, vmmForUser, false, now);
        const team = users ? {users, summaries: budgets.summaries(users, now)} : {};
        return {policy, ...team, ...managedUsage(budgets, users ?? [actor], vmmForUser, now)};
    }
    const [users, connections] = await Promise.all([enrolled(), platformConnections(admin)]);
    if (!users.includes(target)) throw new FSError('ENOENT', 'Unknown enrolled model account');
    const now = new Date();
    return {policy: policyWithHarnesses(budgets, target, vmmForUser, true, now), users, connections, summaries: budgets.summaries(users, now), ...managedUsage(budgets, users, vmmForUser, now)};
}

async function apply(input: z.infer<typeof command>, budgets: GlobalModelBudgets, enrolled: () => Promise<string[]>,
    admin: () => Promise<LLMDeviceDriver>, authorize: () => Promise<boolean>, vmmForUser: VmmForUser) {
    if (!(await enrolled()).includes(input.userId)) throw new FSError('ENOENT', 'Unknown enrolled model account');
    if (input.action === 'save' && input.allowedConnectionIds !== null) {
        const ids = new Set((await platformConnections(admin)).map(connection => connection.id));
        if (input.allowedConnectionIds.some(id => !ids.has(id))) throw new FSError('EINVAL', 'Unknown platform model connection');
    }
    if (!await authorize()) throw new FSError('EACCES', 'Administrator enrollment changed; reload');
    if ('vmId' in input) {
        if (vmmForUser(input.userId) !== input.vmId) throw new FSError('EACCES', 'Harness budget target is outside the assigned VMM');
        if (input.action === 'saveHarness') budgets.harnesses.save(input, input.monthlyUsdMicros, input.expectedRevision);
        else budgets.harnesses.settle(input, input.receiptId, input.period, input.actualUsdMicros);
    } else if (input.action === 'reconcile') budgets.reconcile(input.userId, input.requestId, input.actualTokens, input.actualUsdMicros);
    else savePlatformBudget(budgets, input);
    return policyWithHarnesses(budgets, input.userId, vmmForUser, true);
}

function savePlatformBudget(budgets: GlobalModelBudgets, input: Extract<z.infer<typeof command>, {action: 'save'}>) {
    const {monthlyTokens, monthlyUsdMicros, allowedConnectionIds} = input;
    budgets.save(input.userId, {monthlyTokens, ...(monthlyUsdMicros !== undefined ? {monthlyUsdMicros} : {}),
        allowedConnectionIds: allowedConnectionIds && [...new Set(allowedConnectionIds)]}, input.expectedRevision);
}

function policyWithHarnesses(budgets: GlobalModelBudgets, userId: string, vmmForUser: VmmForUser, includeUnresolved = false, now = new Date()) {
    const vmId = vmmForUser(userId);
    return {...budgets.overview(userId, includeUnresolved, now),
        harnesses: vmId ? billedHarnesses.map(harness => budgets.harnesses.overview({userId, vmId, harness}, now)) : []};
}

async function platformConnections(admin: () => Promise<LLMDeviceDriver>) {
    const driver = await admin();
    await driver.ensureReady();
    return driver.listConnections().filter(connection => connection.metadata?.billingScope === 'global').map(({id, name}) => ({id, name}));
}
