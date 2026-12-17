import {createNestosAppBusClient} from '@nestos/app-transport/http/startup';
import {createModuleLogger} from '@nestos/common/startup';

const log = createModuleLogger('appbus');

export function createBrowserAppBus(fetcher: typeof fetch, signal: AbortSignal) {
    const bus = createNestosAppBusClient({fetcher, isVisible: () => !document.hidden,
        logger: {log: record => {if (record.level === 'warn' || record.level === 'error') log.warn(record.event, {...record});}}});
    const probe = () => bus.triggerProbe();
    for (const event of ['online', 'focus', 'nestos:http-retry', 'pageshow']) window.addEventListener(event, probe, {signal});
    document.addEventListener('visibilitychange', () => {if (!document.hidden) probe();}, {signal});
    return {bus};
}

export type BrowserAppBus = ReturnType<typeof createBrowserAppBus>;
