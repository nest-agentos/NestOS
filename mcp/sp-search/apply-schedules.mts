import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {openCliApplication} from '../../apps/cli/src/application-host.ts';
import type {DigitalTwinService, TwinScanPlanInput} from '../../shared/app-contracts/src/ports/digital-twin.ts';
import type {ToolPackages} from '../../shared/app-contracts/src/ports/flow-installation.ts';
import type {JsonValue} from '../../backend/llm-flow/src/contracts.ts';

const require = createRequire(new URL('../../apps/cli/package.json', import.meta.url));
const {parse} = require('yaml') as typeof import('../../apps/cli/node_modules/yaml');
const {z} = require('zod/v4') as typeof import('../../apps/cli/node_modules/zod/v4');
const schedule = z.strictObject({
    name: z.string().trim().min(1).max(160),
    tool: z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),
    enabled: z.boolean(),
    trigger: z.enum(['manual', 'interval', 'event']),
    intervalMinutes: z.number().int().min(1).max(10080),
    destination: z.enum(['emails', 'calendar', 'notes', 'home']),
    parameters: z.record(z.string(), z.json()),
});

type Schedule = ReturnType<typeof schedule.parse>;

async function installTools(packages: ToolPackages, rows: Schedule[]) {
    const catalog = await packages.list();
    const dependencies = [...new Set(rows.map(row => row.tool))].map(id => {
        const matches = catalog.flatMap(entry => entry.tools.filter(tool => tool.id === id).map(tool => ({entry, tool})));
        if (matches.length !== 1) throw new Error('SCAN_TOOL_NOT_UNIQUE_' + id);
        return matches[0];
    });
    const requested = dependencies.map(({tool}) => tool);
    const receipt = await packages.ensure(requested);
    for (const tool of receipt.tools)
        if (tool.status !== 'ready' && tool.code !== 'TOOL_PACKAGE_TOOL_DISABLED') throw new Error(tool.code ?? 'SCAN_TOOL_INSTALL_FAILED');
    const installed = await packages.list();
    for (const entry of new Map(dependencies.map(({entry}) => [entry.id, entry])).values()) {
        const active = installed.find(item => item.id === entry.id && item.version === entry.version);
        if (!active?.configuration || active.configuration.enabled) continue;
        if (!packages.configure) throw new Error('SCAN_TOOL_CONFIGURATION_UNAVAILABLE');
        const {defaults, disabledTools} = active.configuration;
        await packages.configure(active.id, active.version, {enabled: true, defaults, ...(disabledTools ? {disabledTools} : {})});
    }
    const verified = await packages.ensure(requested);
    for (const tool of verified.tools) if (tool.status !== 'ready') throw new Error(tool.code ?? 'SCAN_TOOL_INSTALL_FAILED');
}

async function applySchedules(twin: DigitalTwinService, rows: Schedule[]) {
    const view = await twin.readView?.({page: 'sources', tab: 'plans'});
    if (!view) throw new Error('SCAN_PLANS_UNAVAILABLE');
    const tools = await twin.collectionTools();
    for (const row of rows) {
        const tool = tools.find(item => item.target.id === row.tool);
        if (!tool) throw new Error('SCAN_TOOL_DISABLED_' + row.tool);
        const input: TwinScanPlanInput = {name: row.name, mode: 'collect', trigger: row.trigger, enabled: row.enabled,
            intervalMinutes: row.intervalMinutes, sourceIds: [], connectionId: '', kinds: ['fact'], tokenLimit: 0,
            collection: {target: tool.target, destination: row.destination, values: row.parameters as Record<string, JsonValue>}};
        const matches = view.scans.plans.filter(item => item.data.name === row.name);
        if (matches.length > 1 || matches.some(item => item.data.collection?.target.id !== row.tool))
            throw new Error('SCAN_PLAN_NAME_CONFLICT');
        const current = matches[0];
        const same = current && Object.entries(input).every(([key, value]) => isDeepStrictEqual(value, current.data[key as keyof TwinScanPlanInput]));
        const id = same ? current.id : await twin.saveScanPlan(current?.id ?? null, current?.revision ?? null, input);
        console.log(JSON.stringify({name: row.name, id, enabled: row.enabled, result: same ? 'unchanged' : 'saved'}));
    }
}

const file = process.argv[2], url = process.argv[3], certificateDirectory = process.argv[4];
if (!file || !url || !certificateDirectory) throw new Error('Usage: apply-schedules.mts FILE HTTPS_URL CERT_DIR');
const {schedules} = z.strictObject({version: z.literal(1), schedules: z.array(schedule).min(1).max(20)})
    .parse(parse(await readFile(file, 'utf8'), {maxAliasCount: 0}));
if (new Set(schedules.map(row => row.name)).size !== schedules.length) throw new Error('SCAN_PLAN_NAMES_DUPLICATE');
const {client, close} = await openCliApplication({connect: url, clientCert: join(certificateDirectory, 'client.crt'),
    clientKey: join(certificateDirectory, 'client.key'), caCert: join(certificateDirectory, 'ca.crt')} as Parameters<typeof openCliApplication>[0]);
try {
    const view = await client.backend.toolboxView(), twin = client.services.digitalTwin;
    try {
        if (!twin || !view.resources.toolPackages) throw new Error('SCAN_CONFIGURATION_UNAVAILABLE');
        await installTools(view.resources.toolPackages, schedules);
        await applySchedules(twin, schedules);
    } finally {await view.dispose();}
} finally {await close();}
