import {ensureLocaleDomain} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';
import type {TwinWorkbenchOptions} from '@nestos/digital-twin-ui';
import type {Cleanup} from '../lifecycle/cleanup-group';
import {lazyResource} from '../lifecycle/lazy-resource';

/** All pages share the authorized toolbox view and a single upstream subscription. */
export function lazyScannerPackages(backend: Pick<ApplicationBackend, 'toolboxView'>, own: (release: Cleanup) => void):
    NonNullable<TwinWorkbenchOptions['packages']> {
    const listeners = new Set<() => void>();
    const resource = lazyResource(async () => {
        const toolbox = await backend.toolboxView();
        try {
            const port = toolbox.resources.toolPackages;
            const unsubscribe = port?.onChange?.(() => {for (const listener of listeners) listener();});
            return {toolbox, port, unsubscribe};
        } catch (error) {
            await toolbox.dispose();
            throw error;
        }
    }, async ({toolbox, unsubscribe}) => {
        try {unsubscribe?.();} finally {await toolbox.dispose();}
    });
    own(resource.close);
    return {
        onChange: listener => {listeners.add(listener); return () => listeners.delete(listener);},
        list: async () => {
            const [packages] = await Promise.all([
                resource.get().then(({port}) => port?.list() ?? []),
                ensureLocaleDomain('toolbox'),
            ]);
            return packages;
        },
        switchVersion: async (...args) => {
            const {port} = await resource.get();
            if (!port?.switchVersion) throw new Error('TOOL_PACKAGE_SWITCH_UNAVAILABLE');
            return port.switchVersion(...args);
        },
    };
}
