import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, readFile, readlink, realpath, stat, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {createServiceControl} from './index.mjs';
import {checkedGeneration, command, guestInstallDirectory, installedConfig, installedExecutable, readConfiguration, serviceStorage, startManagedForRedeploy} from './guest.mjs';
import {artifact, digest, fail, packageStrippedArtifact, validId} from './artifact.mjs';
import {recordBuildTag} from '../../scripts/build-tags.mjs';

const localUnit = 'nestos-cells-local.service';
const vmTarget = 'cell-x1';
const additionalTargets = ['cell-han'];

export function targetsFor(target = 'all') {
    if (target === 'all') return [vmTarget, 'local'];
    if (target === vmTarget || target === 'local' || additionalTargets.includes(target)) return [target];
    throw fail('CELLS_REDEPLOY_TARGET_INVALID');
}

export function parseRedeployArgs(args) {
    let target, version, configOnly = false;
    for (const arg of args) {
        if (arg === '--config-only') {
            if (configOnly) throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
            configOnly = true;
        } else if (arg.startsWith('--artifact=')) {
            const id = arg.slice('--artifact='.length);
            if (version || !validId(id)) throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
            version = id;
        } else if (arg.startsWith('-') || target !== undefined) {
            throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
        } else {
            target = arg;
        }
    }
    if (configOnly && version) throw fail('CELLS_REDEPLOY_ARGUMENTS_INVALID');
    return {targets: targetsFor(target), configOnly, ...(version ? {version} : {})};
}

function cellsSourceDirty(root, cells, git) {
    return Boolean(git(root, 'status', '--porcelain', '--untracked-files=no', '--', 'tools/cells')
        || git(cells, 'status', '--porcelain', '--untracked-files=all', '--', '.'));
}

function rustcFingerprint() {
    try { return execFileSync('rustc', ['--version'], {encoding: 'utf8', timeout: 5000}).trim(); }
    catch { return 'unknown'; }
}

async function tryReuseCellsBuild(root, output, commit, cellsCommit, rustc, rustflags, staging) {
    try {
        const cache = JSON.parse(await readFile(path.join(output, '.build-cache.json'), 'utf8'));
        if (![1, 2].includes(cache.format) || cache.cellsCommit !== cellsCommit || cache.rustc !== rustc || cache.rustflags !== rustflags) return null;
        if (!staging && cache.format === 2 && cache.commit === commit && cache.artifactId) {
            const existing = await artifact(root, cache.artifactId);
            console.info(JSON.stringify({operation: 'cells.build', stage: 'cache', result: 'hit', mode: 'artifact', version: existing.value.id}));
            return {packaged: existing, binarySha256: cache.binarySha256};
        }
        const bytes = await readFile(path.join(output, 'release/cells'));
        if (cache.binarySha256 && digest(bytes) === cache.binarySha256) {
            console.info(JSON.stringify({operation: 'cells.build', stage: 'cache', result: 'hit', mode: 'binary', commit}));
            return {packaged: await packageStrippedArtifact(staging ?? root, commit, bytes), binarySha256: cache.binarySha256};
        }
    } catch (error) {
        if (error.code === 'CELLS_STRIP_FAILED') throw error;
        // A missing or stale build cache falls back to cargo build.
    }
    return null;
}

async function writeCellsBuildCache(output, data) {
    await mkdir(output, {recursive: true});
    await writeFile(path.join(output, '.build-cache.json'), JSON.stringify({format: 2, ...data}) + '\n');
}

export async function build(root, compile, options = {}) {
    const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args],
        {encoding: 'utf8', timeout: 10000}).trim();
    const cells = path.join(root, 'tools/cells'), output = path.join(root, 'release/cells-build');
    const commit = git(root, 'rev-parse', 'HEAD'), before = git(cells, 'rev-parse', 'HEAD');
    const dirty = () => cellsSourceDirty(root, cells, git);
    const check = () => {
        if (git(root, 'rev-parse', 'HEAD') !== commit || dirty() || git(cells, 'rev-parse', 'HEAD') !== before)
            throw fail('BUILD_SOURCE_CHANGED');
    };
    if (dirty()) throw fail('BUILD_SOURCE_DIRTY');
    const useCache = (options.cache ?? !compile) && !process.env.NESTOS_CELLS_NO_CACHE;
    const rustc = useCache ? rustcFingerprint() : '', rustflags = process.env.RUSTFLAGS ?? '';
    const reused = useCache ? await tryReuseCellsBuild(root, output, commit, before, rustc, rustflags, options.staging) : null;
    if (reused) {
        recordBuildTag(root, {commit, check}, 'cells', reused.packaged.value.id);
        if (!options.staging) await writeCellsBuildCache(output, {commit, cellsCommit: before, rustc, rustflags, binarySha256: reused.binarySha256, artifactId: reused.packaged.value.id});
        return reused.packaged;
    }
    if (compile) await compile({root, cells, output});
    else execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', path.join(cells, 'Cargo.toml'),
        '--target-dir', output], {cwd: root, stdio: 'inherit', timeout: 600000});
    check();
    const bytes = await readFile(path.join(output, 'release/cells'));
    const packaged = await packageStrippedArtifact(options.staging ?? root, commit, bytes);
    recordBuildTag(root, {commit, check}, 'cells', packaged.value.id);
    if (useCache) await writeCellsBuildCache(output, {commit, cellsCommit: before, rustc, rustflags, binarySha256: digest(bytes), artifactId: options.staging ? undefined : packaged.value.id});
    return packaged;
}

export async function sameDirectory(first, second) {
    const [a, b] = await Promise.all([stat(first, {bigint: true}), stat(second, {bigint: true})]);
    return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino;
}

export async function sameExecutablePath(running, expected) {
    const executable = running.replace(/ \(deleted\)$/, '');
    return path.basename(executable) === path.basename(expected)
        && (path.dirname(executable) === path.dirname(expected)
            || await sameDirectory(path.dirname(executable), path.dirname(expected)));
}

export async function registeredOptions(target = vmTarget) {
    const config = path.join(homedir(), '.config/nestos/service-modules.json');
    let raw = process.env.NESTOS_SERVICE_MODULES;
    if (!raw) {
        try { raw = await readFile(config, 'utf8'); }
        catch (error) { if (error.code === 'ENOENT') throw fail('SERVICE_MODULE_CONFIG_MISSING'); throw error; }
    }
    let entries;
    try { entries = JSON.parse(raw); }
    catch { throw fail('SERVICE_MODULE_CONFIGURATION_INVALID'); }
    if (!Array.isArray(entries)) throw fail('SERVICE_MODULE_CONFIGURATION_INVALID');
    const matches = entries.filter(entry => entry?.id === target);
    if (!matches.length) throw fail('SERVICE_TARGET_UNAVAILABLE');
    if (matches.length > 1) throw fail('SERVICE_MODULE_DUPLICATE_TARGET');
    return matches[0].options;
}

export async function includeRegisteredTargets(targets, lookup = registeredOptions) {
    if (targets.length === 1) return targets;
    const registered = await Promise.all(additionalTargets.map(async target => {
        try {await lookup(target); return target;}
        catch (error) {
            if (!['SERVICE_TARGET_UNAVAILABLE', 'SERVICE_MODULE_CONFIG_MISSING'].includes(error.code)) throw error;
            return undefined;
        }
    }));
    return [vmTarget, ...registered.filter(Boolean), 'local'];
}

async function vmControl(root, target) {
    const options = await registeredOptions(target);
    if (options?.id !== target || !validId(options.vm) || typeof options.root !== 'string' || !path.isAbsolute(options.root))
        throw fail('SERVICE_BINDING_MISMATCH');
    if (!await sameDirectory(options.root, root)) throw fail('SERVICE_SOURCE_ROOT_MISMATCH');
    if (!guestInstallDirectory(options)) throw fail('CELLS_INSTALL_GUEST_BINDING_MISMATCH');
    const configSource = target === vmTarget ? process.env.NESTOS_CELLS_X1_CONFIG ?? options.configSource : options.configSource;
    return createServiceControl({...options, configSource});
}

async function localPid() {
    const status = await command('systemctl', ['show', localUnit, '-p', 'ActiveState', '-p', 'MainPID']);
    const fields = Object.fromEntries(status.split('\n').map(line => line.split('=')));
    return fields.ActiveState === 'active' && /^[1-9][0-9]*$/.test(fields.MainPID) ? fields.MainPID : undefined;
}

async function localProcess() {
    const pid = await localPid();
    if (!pid) throw fail('SERVICE_NOT_READY');
    const proc = '/proc/' + pid;
    if (!await sameExecutablePath(await readlink(proc + '/exe'), installedExecutable))
        throw fail('LOCAL_CELLS_EXECUTABLE_MISMATCH');
    const [, config] = (await readFile(proc + '/cmdline', 'utf8')).split('\0');
    if (config !== installedConfig) throw fail('CELLS_CONFIG_BINDING_MISMATCH');
    const [binary, status, boot] = await Promise.all([readFile(proc + '/exe'), readFile(proc + '/stat', 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8')]);
    const start = status.slice(status.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    return {hash: digest(binary), generation: checkedGeneration(boot.trim() + ':' + pid + ':' + start)};
}

async function localControl(root) {
    const stateDirectory = path.join(homedir(), '.local/state/nestos/cells-redeploy-local');
    return createServiceControl({id: 'local', vm: 'local', root, executable: installedExecutable, stateDirectory,
        identity: '/dev/null', server: '/dev/null',
        configSource: process.env.NESTOS_CELLS_LOCAL_CONFIG ?? path.join(root, 'tools/cells.toml')}, {
        ...serviceStorage((args, input) => command('sudo', ['-n', ...args], 120000, input)),
        ready: async () => await localPid() !== undefined,
        process: localProcess,
        hash: async () => (await localProcess()).hash,
        restart: () => command('sudo', ['-n', 'systemctl', 'restart', localUnit], 120000),
    });
}

export {readConfiguration} from './guest.mjs';

const serviceSources = '/etc/nestos/firecracker/service-sources';
const parseManifest = `
import json, sys, tomllib
try:
    manifest = tomllib.loads(sys.stdin.read())
    print(json.dumps({"id": manifest.get("id"), "files": manifest.get("files", [])}))
except (TypeError, ValueError):
    sys.exit(1)
`;

export async function vmConfigurationSource(id, source, directory = serviceSources) {
    if (source !== undefined) return source;
    if (!validId(id)) throw fail('CELLS_CONFIG_SOURCE_REQUIRED');
    const parent = path.join(directory, id);
    const manifest = await readConfiguration(path.join(parent, 'service.toml'), {privateFile: false})
        .catch(error => {
            throw fail(error.code === 'CELLS_CONFIG_SOURCE_UNAVAILABLE'
                ? 'CELLS_CONFIG_MANIFEST_UNAVAILABLE' : 'CELLS_CONFIG_MANIFEST_INVALID');
        });
    const definition = await command('python3', ['-c', parseManifest], 5000, manifest).then(JSON.parse)
        .catch(() => {throw fail('CELLS_CONFIG_MANIFEST_INVALID');});
    if (definition.id !== id || !Array.isArray(definition.files)) throw fail('CELLS_CONFIG_MANIFEST_INVALID');
    const candidate = configurationAsset(definition.files);
    const config = path.join(parent, candidate);
    const root = await realpath(parent);
    const resolved = await realpath(config).catch(() => {throw fail('CELLS_CONFIG_SOURCE_UNAVAILABLE');});
    if (resolved !== path.join(root, candidate)) throw fail('CELLS_CONFIG_SOURCE_INVALID');
    return config;
}

function configurationAsset(files) {
    const direct = files.filter(file => file?.target === 'cells.toml');
    const legacy = files.filter(file => file?.target === 'config.toml');
    const candidates = direct.length ? direct : legacy;
    if (!candidates.length) throw fail('CELLS_CONFIG_MANIFEST_SOURCE_NOT_DECLARED');
    if (candidates.length !== 1) throw fail('CELLS_CONFIG_MANIFEST_SOURCE_AMBIGUOUS');
    const source = candidates[0].source;
    if (typeof source !== 'string' || source.split('/').some(part => ['', '.', '..'].includes(part)))
        throw fail('CELLS_CONFIG_SOURCE_INVALID');
    return source;
}

export async function deploymentConfiguration(control, resolveSource = vmConfigurationSource) {
    const {id, configSource, packageId = id} = control.options;
    let source = configSource;
    let kind = id === 'local' ? 'local-file' : 'vm-file';
    if (id !== 'local' && source === undefined) {
        try {source = await resolveSource(packageId);}
        catch (error) {
            if (error.code !== 'CELLS_CONFIG_MANIFEST_UNAVAILABLE') throw error;
            const bytes = await control.installedConfiguration();
            const sha256 = digest(bytes);
            return {bytes, sha256, previous: sha256, kind: 'vm-installed'};
        }
        kind = 'vm-manifest';
    }
    const bytes = await readConfiguration(source);
    return {bytes, sha256: digest(bytes), previous: await control.configuration(), kind};
}

async function validateConfig(binary, bytes, _control, target) {
    const args = target === 'local' ? ['--check-config', '-', '--policy'] : ['--check-config', '-'];
    try {await command(binary, args, 15000, bytes);}
    catch {throw fail('CELLS_CONFIG_INVALID');}
}

export const finishedTarget = row => row.state === 'succeeded' || row.state === 'unchanged';

const controlFor = (root, target) => target === 'local' ? localControl(root) : vmControl(root, target);

async function startForRedeploy(control, target) {
    if (target !== 'local') return startManagedForRedeploy(control.options);
    if (await localPid() !== undefined) return false;
    await command('sudo', ['-n', 'systemctl', 'start', localUnit], 120000);
    return true;
}

export async function redeploy(root, targets, operations, options = {}) {
    const provided = operations ?? {};
    const resolved = operations === undefined
        ? {build, controlFor, deploymentConfiguration, validateConfig, startForRedeploy}
        : {build, controlFor, ...provided};
    const configOnly = options.configOnly === true;
    const operationId = randomUUID();
    const report = {operation: 'cells.redeploy', operationId, ...(configOnly ? {mode: 'config-only'} : {}), targets: []};
    const plans = await preflight(root, targets, resolved, operationId);
    if (plans.some(plan => plan.code)) {
        report.targets = plans.map(({target, code}) => code
            ? {target, state: 'failed', code} : {target, state: 'skipped', code: 'PREFLIGHT_INCOMPLETE'});
        return report;
    }
    const built = await deploymentArtifact(root, resolved, options);
    if (built) report.version = built.value.id;
    const validator = configOnly
        ? (provided.validateConfig ?? ((_binary, bytes, control) => control.validateConfiguration(bytes)))
        : resolved.validateConfig;
    const invalid = await checkConfigurations(plans, built?.binary, validator, operationId, configOnly);
    if (invalid) {
        report.targets = plans.map(row => row.target === invalid.target
            ? {target: row.target, state: 'failed', code: invalid.code}
            : {target: row.target, state: 'skipped', code: 'PREFLIGHT_INCOMPLETE'});
        return report;
    }
    for (const plan of plans) {
        const previous = report.targets.at(-1);
        const result = previous && !finishedTarget(previous)
            ? {state: 'skipped', code: 'EARLIER_TARGET_INCOMPLETE'}
            : configOnly ? await deployConfigOnly(plan, operationId) : await deploy(plan, built, operationId);
        report.targets.push({target: plan.target, ...result});
    }
    return report;
}

function deploymentArtifact(root, resolved, options) {
    if (options.configOnly === true) return undefined;
    return options.version ? artifact(root, options.version) : resolved.build(root);
}

async function checkConfigurations(plans, binary, validate, operationId, requireConfig = false) {
    for (const {target, control, config} of plans) {
        if (!config) {
            if (!requireConfig) continue;
            return {target, code: 'CELLS_CONFIG_SOURCE_REQUIRED'};
        }
        const started = Date.now();
        const event = (result, code) => console.info(JSON.stringify({operation: 'cells.redeploy', operationId,
            target, stage: 'config.validate', result, code, durationMs: Date.now() - started}));
        try {await validate(binary, config.bytes, control, target); event('success');}
        catch (error) {
            const code = error.code ?? 'CELLS_CONFIG_INVALID';
            event('failure', code);
            return {target, code};
        }
    }
}
async function preflight(root, targets, operations, operationId) {
    return Promise.all(targets.map(async target => {
        const started = Date.now();
        const log = (result, code, configurationSource, binding) => console.info(JSON.stringify({operation: 'cells.redeploy',
            operationId, target, stage: 'preflight', result, code, configurationSource, ...binding, durationMs: Date.now() - started}));
        try {
            const control = await operations.controlFor(root, target);
            if (await operations.startForRedeploy?.(control, target))
                console.info(JSON.stringify({operation: 'cells.redeploy', operationId, target, stage: 'start',
                    result: 'success', durationMs: Date.now() - started}));
            await control.reconcilePending?.(operationId);
            const current = await control.describe();
            const config = await operations.deploymentConfiguration?.(control);
            log('success', undefined, config?.kind);
            return {target, control, expectedVersion: current.version, config};
        } catch (error) {
            const code = error.code ?? 'SERVICE_PREFLIGHT_FAILED';
            const binding = code==='SERVICE_BINDING_MISMATCH'
                ? {expectedPackageId:error.expectedPackageId,actualPackageId:validId(error.actualPackageId)?error.actualPackageId:undefined}
                : undefined;
            log('failure', code, undefined, binding);
            return {target, code};
        }
    }));
}

async function deploy({control, target, expectedVersion, config}, artifact, operationId) {
    const request = {operationId, serviceId: target, expectedVersion, targetVersion: artifact.value.id,
        ...(config ? {configSha256: config.sha256, expectedConfigSha256: config.previous} : {})};
    try {
        await control.verifyArtifact({...request, version: request.targetVersion,
            sha256: artifact.digest, sourceVersion: artifact.value.commit});
        await control.submit(request, config?.bytes);
        return present(await control.inspect(request));
    } catch (error) {
        return {state: 'failed', code: error.code ?? 'SERVICE_REDEPLOY_FAILED'};
    }
}

async function deployConfigOnly({control, target, expectedVersion, config}, operationId) {
    const request = {operationId, serviceId: target, expectedVersion, targetVersion: expectedVersion,
        configOnly: true, configSha256: config.sha256, expectedConfigSha256: config.previous};
    try {
        await control.submit(request, config.bytes);
        return present(await control.inspect(request));
    } catch (error) {
        return {state: 'failed', code: error.code ?? 'SERVICE_REDEPLOY_FAILED'};
    }
}

function present(receipt) {
    return receipt.state === 'succeeded' && receipt.changed === false ? {...receipt, state: 'unchanged'} : receipt;
}

export async function redeployStatus(root, targets, operationId) {
    if (!validId(operationId)) throw fail('SERVICE_REQUEST_INVALID');
    const report = {operation: 'cells.redeploy-status', operationId, targets: []};
    for (const target of targets) {
        try {
            const control = await controlFor(root, target);
            report.targets.push({target, ...present(await control.inspectOperation(operationId))});
        } catch (error) {
            report.targets.push({target, state: 'failed', code: error.code ?? 'SERVICE_STATUS_FAILED'});
        }
    }
    return report;
}
