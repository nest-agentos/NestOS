import type {StartupModules} from '@nestos/app-contracts/services';
import {readPageStartup} from '@nestos/app-transport/http/startup';

function cached<T>(read: () => Promise<T>) {
    let pending: Promise<T> | undefined;
    return () => pending ??= read().catch(error => {pending = undefined; throw error;});
}

export function startupSources(initial: StartupModules, bus: Parameters<typeof readPageStartup>[0], signal: AbortSignal) {
    const read = async (key: keyof StartupModules) => {
        const result = await readPageStartup(bus, key, {modules: {[key]: 'full'}}, signal);
        const section = result.modules?.[key];
        if (section?.value?.level !== 'full')
            throw Object.assign(new Error('Startup module unavailable'), {code: section?.code ?? 'STARTUP_MODULE_MISSING'});
        return result.modules!;
    };
    return {
        flows: cached(async () => {
            const value = initial.flows?.value;
            return value?.level === 'full' ? value.data.library : (await read('flows')).flows!.value!.data.library;
        }),
        templates: cached(async () => {
            const value = initial.templates?.value;
            return value?.level === 'full' ? value.data.files : (await read('templates')).templates!.value!.data.files;
        }),
        assistant: async () => {
            const value = initial.assistant?.value;
            if (value?.level === 'full') {delete initial.assistant; return value.data;}
            const response = (await read('assistant')).assistant!.value!;
            if (response.level !== 'full') throw new Error('Missing assistant details');
            return response.data;
        },
    };
}
