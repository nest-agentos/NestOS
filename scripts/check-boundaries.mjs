#!/usr/bin/env node
import { readFile, readdir } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';
import ts from 'typescript';
import { libraries } from './npm-libraries.mjs';
import { WORKSPACE_GROUPS } from './workspace-packages.mjs';

const foundation = new Set(['app-contracts', 'app-transport', 'appbus', 'vfs-core', 'ui-common', 'ui-common-adapter'].map(name => '@nestos/' + name));
const domainUI = new Set(['vfs-ui', 'llm-ui', 'mdxeditor', 'app-shell', 'app-settings', 'llm-ui-adapter', 'mdx-adapter'].map(name => '@nestos/' + name));
const application = new Set(['@nestos/app-core', '@nestos/app-shell', '@nestos/app-settings']);
const coreDependencies = new Set(['app-contracts', 'common', 'llm-context', 'vfs-core', 'durable-kernel', 'kernel-adapters',
    'llm-flow', 'llm-session', 'llm-tasks', 'tools', 'driver-llm', 'vfs-sync', 'cells-driver', 'kanban', 'kanban-development', 'mail', 'mail-tools', 'git-delivery', 'digital-twin', 'dream', 'superadmin'].map(name => '@nestos/' + name));
// Portable codecs are allowed explicitly; native I/O still requires host ports.
coreDependencies.add('js-yaml');
coreDependencies.add('@nestos/llm-swarm');
const portableBackends = new Set(['@nestos/app-core', '@nestos/digital-twin']);
const applicationViews = new Set(['@nestos/app-shell', '@nestos/app-settings', '@nestos/digital-twin-ui']);
const browserGlobals = new Set(['window', 'document', 'localStorage', 'sessionStorage', 'navigator',
    'Window', 'Document', 'Element', 'Node', 'MutationObserver', 'ResizeObserver']);

export function dependencyError(source, target) {
    if (source === target) return;
    if (foundation.has(source) && domainUI.has(target)) return 'L0 foundation must not reference domain UI or the application shell';
    if (source === '@nestos/llm-swarm') return 'llm-swarm receives all host capabilities through ports';
    if (source === '@nestos/workbench') return 'workbench must receive host capabilities through its ports';
    if (source === '@nestos/workbench-ui' && !['@nestos/ui-common', '@nestos/workbench', '@nestos/llm-ui', '@nestos/vfs-core', '@nestos/vfs-ui'].includes(target))
        return 'workbench-ui accepts only ui-common, workbench, llm-ui, vfs-core and vfs-ui';
    if (source === '@nestos/dream-ui') return 'dream-ui must receive all host capabilities through its view ports';
    if (source === '@nestos/usermanagement-ui') return 'usermanagement-ui must receive all host capabilities through its view ports';
    if (source === '@nestos/dream' && target.startsWith('@nestos/') && target !== '@nestos/vfs-core') return 'dream must receive host capabilities through its own ports';
    if (['@nestos/durable-kernel','@nestos/kernel-adapters','@nestos/llm-tasks','@nestos/llm-flow','@nestos/llm-session'].includes(source)
        && ['@nestos/kanban','@nestos/kanban-ui','@nestos/git-delivery','@nestos/superadmin','@nestos/mail-tools','@nestos/digital-twin','@nestos/digital-twin-ui'].includes(target)) return 'execution mechanisms must not depend on application domain policy';
    if (target === '@nestos/mail-tools' && source !== '@nestos/app-core')
        return 'mail-tools is assembled by app-core with user-scoped ports';
    if (target === '@nestos/digital-twin' && source !== '@nestos/app-core')
        return 'digital-twin is assembled by app-core; consume the shared service contract';
    if (target === '@nestos/digital-twin-ui' && source !== '@nestos/app-shell')
        return 'digital-twin-ui is assembled by app-shell';
    if (source === '@nestos/git-delivery' && !['@nestos/common','@nestos/vfs-core','@nestos/tools'].includes(target)) return 'git-delivery owns Git rules and receives execution through ports; it must not depend on application or execution runtimes';
    if (source === '@nestos/superadmin' && target !== '@nestos/vfs-core') return 'superadmin only depends on VFS; application capabilities require host ports';
    if (source === '@nestos/device-tty' && target.startsWith('@nestos/')) return 'device-tty must use owned contracts and must not depend on application packages';
    if (source === '@nestos/image-parser' && target.startsWith('@nestos/') && target !== '@nestos/vfs-core') return 'image-parser only accepts optional VFS host adaptation';
    if (source === '@nestos/ui-common') return 'ui-common must remain dependency-free; host capabilities require generic ports';
    if (source === '@nestos/llm-ui' && target !== '@nestos/ui-common') return 'independent llm-ui may only depend on ui-common';
    if (source === '@nestos/cells-driver' && target.startsWith('@nestos/') &&
        !['@nestos/vfs-core', '@nestos/vfs-sync'].includes(target))
        return 'cells-driver must receive application policy through public ports';
    if ((source === '@nestos/vfs-core' || source.startsWith('@nestos/vfsdriver-')) && target.startsWith('@nestos/') && target !== '@nestos/vfs-core')
        return 'VFS core and drivers must remain independent; drivers may only depend on vfs-core';
    if (source === '@nestos/vfs-sync') return 'vfs-sync must receive all I/O through owned ports';
    if (source === '@nestos/common' && target.startsWith('@nestos/')) return 'common must not depend on capability packages';
    if (source === '@nestos/ui-common-adapter' && target.startsWith('@nestos/') && !['@nestos/common', '@nestos/vfs-core', '@nestos/ui-common'].includes(target)) return 'shared UI must receive domain data through generic ports';
    if (source === '@nestos/kernel-adapters' && ['@nestos/llm-tasks', '@nestos/llm-flow', '@nestos/llm-session'].includes(target)) return 'adapters must not depend on execution or conversation layers';
    if (['@nestos/kernel-adapters', '@nestos/tools', '@nestos/device-tty', '@nestos/llm-tasks', '@nestos/llm-flow', '@nestos/llm-session'].includes(source) &&
        ['@nestos/common', '@nestos/llm-common'].includes(target)) return 'execution capabilities must use owned contracts and injected ports';
    if (source === '@nestos/driver-llm') return 'driver-llm must receive host capabilities through its public ports';
    if (source === '@nestos/llm-context') return 'llm-context must receive I/O through its public ports';
    if (source === '@nestos/mdxeditor' && target.startsWith('@nestos/') && target !== '@nestos/ui-common') return 'mdxeditor must receive host capabilities through its public ports';
    if (source === '@nestos/vfs-ui' && !['@nestos/vfs-core','@nestos/ui-common'].includes(target)) return 'vfs-ui must not depend on host packages; use its public ports';
    if (source === '@nestos/mail' && !['@nestos/vfs-core', '@nestos/ui-common', '@nestos/mdxeditor'].includes(target)) return 'mail only depends on VFS and UI ports';
    if (source === '@nestos/kanban-development' && !['@nestos/kanban','@nestos/git-delivery','@nestos/common','@nestos/llm-session','@nestos/llm-flow','@nestos/app-contracts','@nestos/project-verification'].includes(target)) return 'software-development is an operation plugin and must use public host ports';
    if (source === '@nestos/project-verification' && !['@nestos/common','@nestos/app-contracts'].includes(target)) return 'project verification receives the runner through public host ports';
    if (source === '@nestos/kanban' && target !== '@nestos/vfs-core') return 'kanban may only depend on vfs-core; execution and application policy require host ports';
    if (source === '@nestos/kanban-ui' && !['@nestos/kanban','@nestos/ui-common','@nestos/mdxeditor'].includes(target)) return 'kanban-ui may only depend on Kanban contracts, ui-common and mdxeditor';
    if (source === '@nestos/app-core' && target === '@nestos/ocr') return;
    if (portableBackends.has(source) && !coreDependencies.has(target)) return 'backend may only depend on its platform-neutral capabilities';
    if (source !== '@nestos/app-shell' && application.has(target)) return 'capability packages must not depend on application packages';
}

export function manifestDependencyError(source, target) {
    if (source === '@nestos/driver-llm') return 'driver-llm published manifest must have no runtime dependencies';
    return dependencyError(source, target);
}

function publicSubpath(pkg, subpath) {
    if (subpath === '.') return true;
    return Object.keys(pkg.exports ?? {}).some(key => {
        const [prefix, suffix] = key.split('*');
        return key.includes('*') ? subpath.startsWith(prefix) && subpath.endsWith(suffix) : key === subpath;
    });
}

function ownerOf(file, packages) {
    return packages.find(pkg => file === pkg.dir || file.startsWith(pkg.dir + sep));
}

export function importError(source, file, specifier, packages) {
    if (source.name === '@nestos/llm-swarm' && !specifier.startsWith('.'))
        return 'llm-swarm must receive all external capabilities through ports';
    if (source.name === '@nestos/app-core' && file.startsWith(resolve(source.dir,'src/kanban')+sep)
        && (specifier === '@nestos/durable-kernel' || specifier.startsWith('@nestos/durable-kernel/')))
        return 'Kanban adapters must consume Session execution observations, not Kernel tasks or effects';
    if (source.name === '@nestos/dream' && file !== resolve(source.dir, 'src/vfs.ts')) {
        const storage = specifier.startsWith('.') && resolve(file, '..', specifier).replace(/\.ts$/, '') === resolve(source.dir, 'src/vfs');
        if (specifier === '@nestos/vfs-core' || storage) return 'Dream VFS dependencies belong in its vfs entry';
    }
    if (source.name === '@nestos/image-parser' && specifier === '@nestos/vfs-core' && file !== resolve(source.dir, 'src/vfs.ts'))
        return 'image-parser VFS types and runtime stay in the optional vfs entry';
    if (source.name === '@nestos/llm-ui' && !specifier.startsWith('.') && !['@nestos/ui-common', '@nestos/ui-common/navigation.css', '@nestos/ui-common/content.css'].includes(specifier))
        return 'independent llm-ui may only import ui-common';
    if (source.name === '@nestos/superadmin' && !specifier.startsWith('.') && !/^@nestos\/vfs-core(?:\/|$)/.test(specifier))
        return 'superadmin only imports VFS; application capabilities require host ports';
    if (source.name === '@nestos/mail' && specifier.startsWith('@nestos/ui-common') && !file.startsWith(resolve(source.dir, 'src/ui') + sep))
        return 'mail backend must not load UI';
    if (source.name === '@nestos/app-core' && (specifier === '@nestos/ocr' || specifier.startsWith('@nestos/ocr/')) && specifier !== '@nestos/ocr/protocol')
        return 'app-core may only import the portable OCR protocol';
    if (source.name === '@nestos/kanban-ui' && (specifier === '@nestos/kanban' || specifier.startsWith('@nestos/kanban/')) && specifier !== '@nestos/kanban/contracts')
        return 'kanban-ui must consume only the public contracts entry, never backend implementations';
    if ((source.host || source.name === '@nestos/app-transport') && file.startsWith(resolve(source.dir, 'src/rpc') + sep)) {
        const local = specifier.startsWith('.') && resolve(file, '..', specifier).startsWith(resolve(source.dir, 'src/rpc') + sep);
        if (!local && !['@nestos/vfs-core', '@nestos/vfs-core/protocol'].includes(specifier)) return 'RPC mechanisms must receive application metadata through injection';
    }
    if (source.name === '@nestos/app-shell' && (specifier === '@nestos/app-core' || specifier.startsWith('@nestos/app-core/')))
        return 'frontend shell must use shared app-contracts and injected backend ports; runtime assembly belongs to hosts';
    if (specifier === '@nestos/kernel-adapters/llm' && (source.host || ['@nestos/app-core', '@nestos/app-shell'].includes(source.name)))
        return 'hosts must select explicit LLM core, presets or config entries';
    if (source.name === '@nestos/llm-ui-adapter' && file !== resolve(source.dir, 'src/settings.ts') && !file.startsWith(resolve(source.dir, 'src/settings') + sep)) {
        const target = specifier.startsWith('.') ? resolve(file, '..', specifier).replace(/\.ts$/, '') : '';
        const settings = resolve(source.dir, 'src/settings');
        if (specifier.startsWith('@nestos/llm-ui/settings') || target === settings || target.startsWith(settings + sep))
            return 'chat and shared UI must not load optional settings implementations';
    }
    if (source.name === '@nestos/llm-ui-adapter' && specifier === '@nestos/kernel-adapters/llm/mcp-host')
        return 'settings UI must query service instance capabilities, not the global host registry';
    if (source.name === '@nestos/llm-ui-adapter' && specifier === '@nestos/kernel-adapters/llm')
        return 'settings UI must use config codecs, contracts or explicit host ports; not the management aggregate';
    if (source.name === '@nestos/llm-ui-adapter' && /\.flow(?:\?raw)?$/.test(specifier))
        return 'UI must receive Flow template catalogs from the host';
    if (source.name === '@nestos/llm-ui-adapter' && specifier === '@nestos/llm-session')
        return 'chat UI must use session contracts and injected views; runtime instances belong to the host';
    if (portableBackends.has(source.name) && (specifier.startsWith('node:') || builtinModules.includes(specifier))) return 'backend must receive native capabilities through injected ports';
    if (specifier.startsWith('.')) {
        const target = ownerOf(resolve(file, '..', specifier), packages);
        return target && target !== source ? 'cross-package relative imports bypass public exports' : undefined;
    }
    if ((portableBackends.has(source.name) || ['@nestos/driver-llm', '@nestos/llm-context'].includes(source.name)) &&
        !specifier.startsWith('node:') && !builtinModules.includes(specifier)) {
        const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        const error = dependencyError(source.name, name);
        if (error) return error;
    }
    const target = packages.find(pkg => specifier === pkg.name || specifier.startsWith(pkg.name + '/'));
    if (!target) return;
    if (target.host && !source.host) return 'packages must not depend on app hosts';
    const direction = source.host ? undefined : dependencyError(source.name, target.name);
    if (direction) return direction;
    const subpath = specifier === target.name ? '.' : '.' + specifier.slice(target.name.length);
    if (!publicSubpath(target, subpath)) return 'import must use a declared package export';
}

function moduleSpecifier(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0];
    if (ts.isExternalModuleReference(node)) return node.expression;
}

// Resolve local bindings only when a file actually uses a browser global's name.
function localSymbols(ast) {
    const options = {noLib: true, noResolve: true, target: ts.ScriptTarget.Latest};
    const host = ts.createCompilerHost(options);
    host.getSourceFile = name => name === ast.fileName ? ast : undefined;
    return ts.createProgram([ast.fileName], options, host).getTypeChecker();
}

function browserReference(node, symbols) {
    if (!ts.isIdentifier(node)) return false;
    if (!browserGlobals.has(node.text) && !/^HTML\w*Element$/.test(node.text)) return false;
    const parent = node.parent;
    if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return parent.expression.getText() === 'globalThis';
    if (ts.isTypeAliasDeclaration(parent) || ts.isTypeReferenceNode(parent)) {
        const local = symbols().getSymbolAtLocation(node)?.declarations?.some(ts.isTypeAliasDeclaration);
        if (local) return false;
    }
    if (node.text !== 'window' && node.text !== 'document') return true;
    const checker = symbols();
    const symbol = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
    return !symbol?.declarations?.some(item => ts.isParameter(item) || ts.isBindingElement(item) || ts.isVariableDeclaration(item));
}

export function sourceErrors(source, file, text, packages) {
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    let checker;
    const symbols = () => checker ??= localSymbols(ast);
    const errors = [];
    const report = (node, message) => errors.push(`${file}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${message}`);
    const visit = node => {
        if (applicationViews.has(source.name) && ts.isStringLiteralLike(node) && /(?:\.|^)vfs-[\w-]+/.test(node.text))
            report(node, 'UI must use public VFS options/events instead of internal DOM classes');
        if (source.name === '@nestos/llm-ui-adapter' && ts.isStringLiteralLike(node) && node.text === 'app_create_params')
            report(node, 'UI must receive initial input through instance options, not ambient host storage');
        const specifier = moduleSpecifier(node);
        if (source.name === '@nestos/app-contracts' && ts.isExportDeclaration(node) && specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('@nestos/kanban'))
            report(node, 'Kanban contracts belong to the independent library; import its public entry directly');
        if (source.name === '@nestos/app-core' && file.startsWith(resolve(source.dir, 'src/kanban') + sep) && ts.isExportDeclaration(node) && specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('@nestos/kanban'))
            report(node, 'NestOS Kanban adapters must not forward independent library APIs');
        if (specifier && ts.isStringLiteralLike(specifier)) {
            const error = importError(source, file, specifier.text, packages);
            if (error) report(node, `${error} (${specifier.text})`);
        }
        if (['@nestos/kernel-adapters', '@nestos/llm-session', '@nestos/llm-ui-adapter'].includes(source.name) &&
            ts.isIdentifier(node) && node.text === 'DEFAULT_HARNESS_TOOL_IDS')
            report(node, 'NestOS default tool grants belong to the host; capabilities receive injected policy');
        if (applicationViews.has(source.name) && ts.isIdentifier(node) && ['LocalBackendPort', 'LocalApplicationServices', 'IVFSManager', 'SessionFilesService', 'DirectoryMountService'].includes(node.text))
            report(node, 'UI must consume ApplicationClient ports, not backend construction contracts');
        if ((portableBackends.has(source.name) || ['@nestos/workbench', '@nestos/llm-swarm'].includes(source.name)) && browserReference(node, symbols))
            report(node, `${source.name.slice(8)} must not reference DOM or browser storage`);
        if (portableBackends.has(source.name) && file === resolve(source.dir, 'src/index.ts') &&
            ts.isExportDeclaration(node) && !node.exportClause) report(node, 'backend public exports must be explicit');
        ts.forEachChild(node, visit);
    };
    visit(ast);
    return errors;
}

export function vfsStyleErrors(source, file, text) {
    if (!applicationViews.has(source.name)) return [];
    return text.split('\n').flatMap((line, index) => /\.vfs-[\w-]+/.test(line)
        ? [`${file}:${index + 1}: UI must style its own layout or public VFS CSS variables, not internal component selectors`] : []);
}

async function filesIn(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const files = await Promise.all(entries.map(entry => entry.isDirectory() ? filesIn(resolve(dir, entry.name)) : resolve(dir, entry.name)));
    return files.flat().filter(file => /\.[cm]?[jt]sx?$/.test(file) || file.endsWith('.css'));
}

async function readPackages(root, group) {
    const entries = await readdir(resolve(root, group), { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    const packages = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
        const dir = resolve(root, group, entry.name);
        // The historical demo lives under packages but is an executable Vite host.
        try { return { ...JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8')), dir, host: group === 'apps' || (group === 'packages' && entry.name === 'demo') }; }
        catch (error) { if (error.code === 'ENOENT') return; throw error; }
    }));
    return packages.filter(Boolean);
}

export async function checkBoundaries(root) {
    const packages = (await Promise.all(WORKSPACE_GROUPS.map(group => readPackages(root, group)))).flat();
    for (const library of libraries) {
        if (packages.some(pkg => pkg.name === library.name)) continue;
        const dir = resolve(root, 'node_modules', library.name);
        packages.push({ ...JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8')), dir, external: true });
    }
    const errors = [];
    for (const pkg of packages) {
        for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
            const target = packages.find(candidate => candidate.name === name);
            if (pkg.host) continue;
            const error = target?.host ? 'packages must not depend on app hosts' : manifestDependencyError(pkg.name, name);
            if (error) errors.push(`${relative(root, pkg.dir)}/package.json: ${error} (${name})`);
        }
        for (const file of pkg.external ? [] : await filesIn(resolve(pkg.dir, 'src'))) {
            if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
            const text = await readFile(file, 'utf8');
            errors.push(...(file.endsWith('.css') ? vfsStyleErrors(pkg, file, text) : sourceErrors(pkg, file, text, packages)));
        }
    }
    return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const errors = await checkBoundaries(root);
    if (errors.length) { process.stderr.write(errors.join('\n') + '\n'); process.exitCode = 1; }
    else process.stdout.write('Architecture boundaries passed (production sources and dependencies).\n');
}
