#!/usr/bin/env node
/**
 * 文档与代码同步检查（活文档专用）。
 *
 * 检查三类问题：
 *   1. 已删除的符号仍出现在活文档中（重构后未同步；"取代/已删除/旧"等历史表述仅告警）；
 *   2. 反引号里的仓库文件路径不存在（悬空引用）；
 *   3. 相对 Markdown 链接失效。
 *
 * Active docs include doc, doc/design, doc/review, and workspace documentation.
 * Historical protocol background in doc/feat/ checks links only, preserving historical API examples.
 *
 * 用法：node scripts/check-docs.mjs   （或 pnpm docs:check）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORKSPACE_GROUPS } from './workspace-packages.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const TOP_DIRS = [...WORKSPACE_GROUPS, 'doc', 'scripts', 'tests'];

/** 已被删除/更名的符号：活文档中不应再出现（历史表述仅告警）。 */
const REMOVED_SYMBOLS = [
    'IModuleFS', 'ModuleDriver', 'ModuleContext', 'BaseModuleService',
    'IChatEngine', 'ChatEngine', 'FlowAssetStore', 'FS_MODULE_CHAT',
    'chat-engine.ts', 'chat-kernel-storage', 'CHAT_HARNESS_STORAGE_KIND',
    'ChatKernelStorageResolver', 'chatKernelStorage',
    'updateBoundNodeId', 'getSessionNodeId', 'getSessionIdFromNodeId', 'initializeExistingFile',
    'llm-runtime', 'AssemblyInput', 'DependencyCollector',
    'module:mounted', 'module:unmounted',
    'app-shell/src/strategies', 'llm-ui/src/editors/',
];
const HISTORICAL_CONTEXT = /(取代|替代|已删除|已移除|更名|旧|原|历史|迁移|归档|没有|不再|不存在|弃用)/;
/** 允许出现在文档中的非仓库路径（示例、外部路径、占位符）。 */
const EXTERNAL_PATH = /[<>{}*…]|^[a-z]+:\/\//;

function collectDocs() {
    const docs = ['AGENTS.md', ...WORKSPACE_GROUPS.map(group => `${group}/AGENTS.md`).filter(path => existsSync(join(ROOT, path)))];
    for (const name of readdirSync(join(ROOT, 'doc'))) {
        if (name.endsWith('.md') && statSync(join(ROOT, 'doc', name)).isFile()) docs.push(`doc/${name}`);
    }
    for (const folder of ['doc/design', 'doc/review', 'doc/packages']) {
        for (const name of readdirSync(join(ROOT, folder))) {
            if (name.endsWith('.md')) docs.push(`${folder}/${name}`);
        }
    }
    for (const directory of workspaceDirs()) {
        for (const filename of ['AGENTS.md', 'README.md']) {
            if (existsSync(join(ROOT, directory, filename))) docs.push(`${directory}/${filename}`);
        }
        for (const folder of ['doc', 'docs']) {
            const docDir = join(ROOT, directory, folder);
            if (!existsSync(docDir)) continue;
            for (const name of readdirSync(docDir)) {
                if (name.endsWith('.md')) docs.push(`${directory}/${folder}/${name}`);
            }
        }
    }
    return docs.sort();
}

function workspaceDirs() {
    const dirs = [];
    for (const base of WORKSPACE_GROUPS) {
        if (!existsSync(join(ROOT, base))) continue;
        for (const name of readdirSync(join(ROOT, base))) {
            if (statSync(join(ROOT, base, name)).isDirectory()) dirs.push(`${base}/${name}`);
        }
    }
    return dirs;
}

const WORKSPACE_DIRS = workspaceDirs();
const WORKSPACE_NAMES = WORKSPACE_DIRS.map(dir => dir.split('/')[1]);
const verifiedGitlinks = new Set();
let frozenGitlinks;

function git(...args) {
    const result = spawnSync('git', args, {cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});
    return result.status === 0 ? result.stdout : undefined;
}

function readFrozenGitlinks() {
    const index = git('ls-files', '--stage', '-z');
    const common = git('rev-parse', '--path-format=absolute', '--git-common-dir')?.trim();
    if (!index || !common) return [];
    return index.split('\0').flatMap(row => {
        const match = /^160000 ([a-f0-9]{40,64}) 0\t(.+)$/.exec(row);
        if (!match || existsSync(join(ROOT, match[2], '.git'))) return [];
        return [{path: match[2], revision: match[1], gitDir: join(common, 'modules', match[2])}];
    });
}

/** Verify a missing link against the indexed commit of an uninitialized submodule. */
function verifiedFrozenTarget(path) {
    const local = relative(ROOT, path);
    const target = local.split(sep).join('/');
    if (!target || isAbsolute(local) || target === '..' || target.startsWith('../')) return false;
    frozenGitlinks ??= readFrozenGitlinks();
    const link = frozenGitlinks.find(row => target.startsWith(row.path + '/'));
    if (!link || !existsSync(link.gitDir)) return false;
    if (verifiedGitlinks.has(target)) return true;
    const object = link.revision + ':' + target.slice(link.path.length + 1);
    if (git('--git-dir=' + link.gitDir, 'cat-file', '-e', object) === undefined) return false;
    verifiedGitlinks.add(target);
    return true;
}

function hasReference(paths) {
    return paths.some(path => existsSync(path)) || paths.some(verifiedFrozenTarget);
}

/** 只校验"看起来是仓库路径"的引用；概念路径（如 `_agent/AGENT.md`）不校验。 */
function isRepoReference(ref) {
    if (EXTERNAL_PATH.test(ref) || ref.startsWith('/')) return false;
    if (!ref.includes('/')) return false;
    const head = ref.split('/')[0];
    return TOP_DIRS.includes(head) || WORKSPACE_NAMES.includes(head) || ref.includes('/src/');
}

function resolveReference(doc, ref) {
    const candidates = [ref, join(dirname(doc), ref)];
    const owner = WORKSPACE_DIRS.find(dir => doc.startsWith(`${dir}/`));
    if (owner) candidates.push(join(owner, ref));
    const head = ref.split('/')[0];
    if (TOP_DIRS.includes(head)) return hasReference(candidates.map(candidate => resolve(ROOT, candidate)));
    if (WORKSPACE_NAMES.includes(head)) {
        const rest = ref.slice(head.length + 1);
        for (const group of WORKSPACE_GROUPS) candidates.push(`${group}/${head}/${rest}`, `${group}/${head}/src/${rest}`);
    }
    for (const group of WORKSPACE_GROUPS) candidates.push(`${group}/${ref}`);
    for (const dir of WORKSPACE_DIRS) candidates.push(`${dir}/${ref}`, `${dir}/src/${ref}`);
    return hasReference(candidates.map(candidate => resolve(ROOT, candidate)));
}

const PATH_REF = /`([A-Za-z0-9_@./-]+\/[A-Za-z0-9_@./-]+\.(?:ts|tsx|js|mjs|md|json|css|rs|yml|yaml|toml))`/g;
const MD_LINK = /\]\(([^)\s]+?)(?:#[^)]*)?\)/g;

const errors = [];
const warnings = [];
const activeDocs = collectDocs();
function checkLinks(doc) {
    readFileSync(join(ROOT, doc), 'utf8').split('\n').forEach((line, index) => {
        for (const match of line.matchAll(MD_LINK)) {
            const target = match[1];
            if (/^(?:https?:|mailto:|#)/.test(target)) continue;
            if (!hasReference([resolve(ROOT, dirname(doc), target)])) errors.push(`[broken-link] ${doc}:${index + 1} → ${target}`);
        }
    });
}
for (const doc of activeDocs) {
    const text = readFileSync(join(ROOT, doc), 'utf8');
    text.split('\n').forEach((line, index) => {
        const where = `${doc}:${index + 1}`;
        for (const symbol of REMOVED_SYMBOLS) {
            const pattern = new RegExp(`(^|[^A-Za-z0-9_])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`);
            if (pattern.test(line)) (HISTORICAL_CONTEXT.test(line) ? warnings : errors).push(`[removed-symbol] ${where} → ${symbol}`);
        }
        for (const match of line.matchAll(PATH_REF)) {
            const ref = match[1];
            if (!isRepoReference(ref)) continue;
            if (!resolveReference(doc, ref)) errors.push(`[dangling-path] ${where} → ${ref}`);
        }
    });
}
const historicalDocs = readdirSync(join(ROOT, 'doc/feat')).filter(name => name.endsWith('.md')).map(name => `doc/feat/${name}`);
for (const doc of [...activeDocs, ...historicalDocs]) checkLinks(doc);

// A package without its own AGENTS.md silently drops out of this check (collectDocs
// only adds existing files), so surface the gap instead of hiding it.
for (const directory of WORKSPACE_DIRS) {
    if (!existsSync(join(ROOT, directory, 'package.json'))) continue;
    if (!existsSync(join(ROOT, directory, 'AGENTS.md'))) warnings.push(`[missing-doc] ${directory}/AGENTS.md`);
}

for (const warning of warnings) console.warn(`  告警 ${warning}`);
if (errors.length) {
    console.error(`\n文档同步检查失败：${errors.length} 处问题\n`);
    for (const error of errors) console.error(`  ${error}`);
    console.error('\n修正后重跑：pnpm docs:check');
    process.exit(1);
}
console.log(`文档同步检查通过（${activeDocs.length} 份活文档、${historicalDocs.length} 份历史文档链接，${warnings.length} 条历史表述告警）`);
if (verifiedGitlinks.size) console.log(`按冻结子模块提交核对了 ${verifiedGitlinks.size} 个链接目标`);
