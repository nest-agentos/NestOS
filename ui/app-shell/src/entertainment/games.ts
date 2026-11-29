import {ACTION_ICONS, createModuleLogger, getLocale, randomUUID, t} from '@nestos/common';
import {GAME_PLUGIN_API_VERSION, GamePluginRegistry} from '@nestos/entertainment-ui';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {VirtualView} from '../browser/editor-connector';

const log = createModuleLogger('entertainment');
const resource = (id: string) => 'games/' + id;
export const isGameResource = (path: string) => /^games\/[a-z0-9-]+$/.test(path);

export function entertainmentGames(backend: ApplicationBackend, slug: string, navigate: (path: string) => Promise<void>) {
    const registry = new GamePluginRegistry([{
        manifest: {id: 'xiangqi', version: '0.1.0', apiVersion: GAME_PLUGIN_API_VERSION,
            menu: {label: t('application.xiangqi')}, usesLlm: true},
        async load() {
            const [module] = await Promise.all([import('@nestos/cchess'), import('@nestos/cchess/style.css')]);
            return module.game;
        },
    }]);
    const navigationContent = document.createElement('nav');
    navigationContent.className = 'entertainment-game-menu';
    navigationContent.setAttribute('aria-label', t('application.entertainmentGames'));
    const virtualViews = registry.list().map((manifest): VirtualView => {
        const path = resource(manifest.id);
        navigationContent.append(gameLink(slug, path, manifest.menu.label, navigate));
        return {id: path, title: manifest.menu.label, icon: ACTION_ICONS.entertainmentView, preview: false,
            mount: (container, signal) => mountGame(registry, manifest.id, backend, container, signal)};
    });
    return {navigationContent, virtualViews};
}

function gameLink(slug: string, path: string, label: string, navigate: (path: string) => Promise<void>): HTMLAnchorElement {
    const link = document.createElement('a');
    link.href = '#/' + slug + '/' + path; link.textContent = label;
    link.addEventListener('click', event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); void navigate(path);
    });
    return link;
}

async function mountGame(registry: GamePluginRegistry, id: string, backend: ApplicationBackend, root: HTMLElement, signal: AbortSignal) {
    const operationId = randomUUID(), started = performance.now();
    let stage = 'load';
    try {
        const {gameLlm} = await import('./game-llm');
        const registration = registry.get(id)!;
        const game = await registration.load();
        signal.throwIfAborted(); stage = 'mount';
        const view = game.mount({root, signal, locale: getLocale(), llm: registration.manifest.usesLlm
            ? {available: true, port: gameLlm(backend, registration.manifest.menu.label)} : undefined});
        log.info('game.open', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        return view;
    } catch (error) {
        const code = signal.aborted ? 'GAME_OPEN_CANCELLED' : stage === 'load' ? 'GAME_LOAD_FAILED' : 'GAME_MOUNT_FAILED';
        log.warn('game.open', {operationId, stage, code, result: 'failure', durationMs: Math.round(performance.now() - started)});
        if (signal.aborted) throw error;
        throw Object.assign(new Error(t(stage === 'load' ? 'application.gameLoadFailed' : 'application.gameMountFailed')), {code});
    }
}
