import type {ApplicationViewEvent, ToolboxView} from '@nestos/app-contracts/services';
import {prepareFileObserver} from '../application/file-observers';
import type {ApplicationObservation} from './application-observation';

/** The toolbox owns both registrations until disposal. Only the first consumer of each source replays startup. */
export function observeInitialToolbox(view: ToolboxView, source: ApplicationObservation, fail: (error: unknown) => never): ToolboxView {
    const joined = new Set<ApplicationViewEvent['topic']>();
    const stops = new Set<() => void>();
    const listen = (topic: 'navigation' | 'configuration', forward: (event: ApplicationViewEvent) => void) => {
        const cursor = joined.has(topic) ? source.getCursor() : 0;
        joined.add(topic);
        try {
            const stop = source.observe(cursor, event => {if (event.topic === topic) forward(event);});
            stops.add(stop);
            return () => {if (stops.delete(stop)) stop();};
        } catch (error) {return fail(error);}
    };
    prepareFileObserver(view.files, listener => listen('navigation', event => {
        if (event.topic === 'navigation') listener(event.value);
    }), 'view');
    const subscribe = (listener: () => void) => listen('configuration', listener);
    const resources = new Proxy(view.resources, {get: (target, key) =>
        key === 'subscribe' ? subscribe : Reflect.get(target, key, target)});
    return {...view, resources, dispose: async () => {
        for (const stop of stops) stop();
        stops.clear();
        await view.dispose();
    }};
}
