import {createNestosAppBusClient} from '@nestos/app-transport/http';
import {createModuleLogger} from '@nestos/common';

const log = createModuleLogger('appbus');

export function createBrowserAppBus(fetcher: typeof fetch, signal: AbortSignal) {
    const connected = new Set<() => void>();
    const bus = createNestosAppBusClient({fetcher, isVisible: () => !document.hidden,
        logger: {log: record => {if (record.level === 'warn' || record.level === 'error') log.warn(record.event, {...record});}},
        onEventStateChange: state => {if (state === 'Live') for (const listener of connected) listener();}});
    const probe = () => bus.triggerProbe();
    for (const event of ['online', 'focus', 'nestos:http-retry', 'pageshow']) window.addEventListener(event, probe, {signal});
    document.addEventListener('visibilitychange', () => {if (!document.hidden) probe();}, {signal});
    return {bus, onConnected: (listener: () => void) => {connected.add(listener); return () => {connected.delete(listener);};}};
}

export type BrowserAppBus = ReturnType<typeof createBrowserAppBus>;
