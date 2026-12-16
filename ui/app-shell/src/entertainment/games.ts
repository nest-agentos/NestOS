import type {ICommandBus} from '@nestos/llm-session/contracts';
import {ACTION_ICONS, CHAT_ICONS, TOOLBOX_ICONS, createModuleLogger, getLocale, randomUUID, t} from '@nestos/common';
import {GAME_PLUGIN_API_VERSION, GamePluginRegistry} from '@nestos/entertainment-ui';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {VirtualView} from '../browser/editor-connector';
import type {ListNavigationLink} from '@nestos/vfs-ui';
import type {GameHarness} from './game-harness';
import {openGameStorage} from './game-storage';

const log = createModuleLogger('entertainment');
const resource = (id: string) => 'games/' + id;
export const isGameResource = (path: string) => /^games\/[a-z0-9-]+$/.test(path);

export function entertainmentGames(backend: ApplicationBackend, slug: string, navigate: (path: string) => Promise<void>, harness?: GameHarness & {commandBus?: ICommandBus}):
    {navigationLinks: ListNavigationLink[]; virtualViews: VirtualView[]} {
    const registry = new GamePluginRegistry([{
        manifest: {id: 'xiangqi', version: '0.1.0', apiVersion: GAME_PLUGIN_API_VERSION,
            menu: {label: t('application.xiangqi')}, usesLlm: true, savesGame: true},
        async load() {
            const [module, {sessionReferenceCandidates, sessionReferenceExcerpt}] = await Promise.all([
                import('@nestos/cchess'), import('@nestos/llm-ui-adapter/independent'), import('@nestos/cchess/style.css'),
            ]);
            const scope = {navigation: 'projects'};
            const commands = harness?.commandBus;
            return module.createXiangqiGame(input => ({
                onMention: sessionReferenceCandidates(commands, scope, true),
                onChange: () => input.input.setCustomValidity(''),
                onSubmit: async () => {
                    const text = input.input.value;
                    try {
                        const excerpt = await sessionReferenceExcerpt(commands, scope, text);
                        if (!input.signal.aborted && input.input.value === text) input.onSubmit(excerpt ? `${text}\n\n${excerpt}` : text);
                    } catch {
                        if (!input.signal.aborted) {input.input.setCustomValidity(t('room.error.ROOM_REFERENCE_UNAVAILABLE')); input.input.reportValidity();}
                    }
                },
            }));
        },
    }]);
    const entries = registry.list().map(manifest => {
        const path = resource(manifest.id);
        const link: ListNavigationLink = {href: '#/' + slug + '/' + path, resourceId: path, label: manifest.menu.label,
            icon: ACTION_ICONS.entertainmentView, open: () => navigate(path)};
        const view: VirtualView = {id: path, title: link.label, icon: ACTION_ICONS.entertainmentView, preview: false, floatingMobileWindows: manifest.id === 'xiangqi',
            mount: (container, signal) => mountGame(registry, manifest.id, backend, container, signal, harness)};
        return {link, view};
    });
    return {navigationLinks: entries.map(entry => entry.link), virtualViews: entries.map(entry => entry.view)};
}

async function mountGame(registry: GamePluginRegistry, id: string, backend: ApplicationBackend, root: HTMLElement, signal: AbortSignal, harness?: GameHarness) {
    const operationId = randomUUID(), started = performance.now();
    let stage = 'load';
    try {
        const registration = registry.get(id)!;
        const folderSegments = [t('application.entertainment'), registration.manifest.menu.label];
        const [{gameLlm}, game, storage] = await Promise.all([import('./game-llm'), registration.load(),
            registration.manifest.savesGame ? openGameStorage(backend, id, signal, folderSegments) : undefined]);
        signal.throwIfAborted(); stage = 'mount';
        const gameTitle = folderSegments.join('-');
        const view = game.mount({root, signal, storage, icons: {microphone: CHAT_ICONS.microphone, settings: TOOLBOX_ICONS.settings, review: CHAT_ICONS.thinking}, locale: getLocale(), llm: registration.manifest.usesLlm
            ? {available: true, port: gameLlm(backend, gameTitle, harness, folderSegments)} : undefined});
        log.info('game.open', {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
        return view;
    } catch (error) {
        const unreadable = (error as {code?: string})?.code === 'GAME_SAVE_READ_FAILED';
        const code = signal.aborted ? 'GAME_OPEN_CANCELLED' : unreadable ? 'GAME_SAVE_READ_FAILED' : stage === 'load' ? 'GAME_LOAD_FAILED' : 'GAME_MOUNT_FAILED';
        log.warn('game.open', {operationId, stage, code, result: 'failure', durationMs: Math.round(performance.now() - started)});
        if (signal.aborted) throw error;
        throw Object.assign(new Error(t(unreadable ? 'application.gameSaveReadFailed'
            : stage === 'load' ? 'application.gameLoadFailed' : 'application.gameMountFailed')), {code});
    }
}
