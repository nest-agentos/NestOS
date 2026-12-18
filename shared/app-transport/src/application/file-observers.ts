import type {FSEvent} from '@nestos/vfs-core';

type Listener = (event: FSEvent) => void;
type Stop = (() => void) & {ready?: Promise<unknown>};
interface Registration<T=FSEvent> {listener: (event:T)=>void}
interface Connection {stop?: Stop}
type Subscribe = (listener: Listener) => Stop;
interface ProxyObservers {onAny?: Subscribe; on?: unknown}
interface Group {onAny: Subscribe; on(type: string, listener: Listener): Stop; update(subscribe: Subscribe): void}
const groups = new WeakMap<object, Group>();
const prepared = new WeakMap<object, Subscribe>();
type Subscription<T>=(listener:(event:T)=>void)=>Stop;
const changes=new WeakMap<object,ReturnType<typeof sharedSubscriptions<unknown>>>();

/** Configuration/status listeners share one remote registration per capability. */
export function shareChangeObservers(proxy:{onChange?:Subscription<unknown>}):void {
    if(!proxy.onChange)return;
    let group=changes.get(proxy);
    if(group&&proxy.onChange===group.subscribe)return;
    if(group)group.update(proxy.onChange.bind(proxy));
    else{group=sharedSubscriptions(proxy.onChange.bind(proxy));changes.set(proxy,group);}
    proxy.onChange=group.subscribe;
}

/** One remote callback per capability, with independent local event interests. */
export function shareFileObservers(proxy: ProxyObservers): void {
    if (!proxy.onAny) return;
    let group = groups.get(proxy);
    if (group && proxy.onAny === group.onAny) {proxy.on = group.on; return;}
    const remote = proxy.onAny.bind(proxy);
    const connect: Subscribe = listener => (prepared.get(proxy) ?? remote)(listener);
    if (group) group.update(connect);
    else {group = observerGroup(connect); groups.set(proxy, group);}
    proxy.onAny = group.onAny; proxy.on = group.on;
}
/** The first local group adopts one authorized registration. Later groups use the live port. */
export function prepareFileObserver(proxy: object, subscribe: Subscribe, lifetime: 'group' | 'view' = 'group'): void {
    if (!groups.has(proxy)) throw new Error('FILE_OBSERVER_UNAVAILABLE');
    prepared.set(proxy, listener => {
        if (lifetime === 'group') prepared.delete(proxy);
        return subscribe(listener);
    });
}
function observerGroup(initial: Subscribe): Group {
    const group=sharedSubscriptions(initial);
    return {onAny:group.subscribe,on:(type,listener)=>group.subscribe(event=>{if(event.type===type)listener(event);}),update:group.update};
}
function sharedSubscriptions<T>(initial:Subscription<T>) {
    let subscribe = initial;
    const listeners = new Set<Registration<T>>(); let connection: Connection | undefined;
    const connect = () => {
        if (connection) return;
        const active: Connection = {}; connection = active;
        try {
            active.stop = subscribe(event => {if (connection === active) deliver(listeners, event);});
            void active.stop.ready?.catch(() => {if (connection === active) connection = undefined;});
        } catch (error) {connection = undefined; throw error;}
    };
    const onAny: Subscription<T> = listener => {
        const registration = {listener}; listeners.add(registration);
        try {connect();} catch (error) {listeners.delete(registration); throw error;}
        return () => {
            if (!listeners.delete(registration) || listeners.size) return;
            const previous = connection; connection = undefined; previous?.stop?.();
        };
    };
    return {subscribe:onAny,update:(next:Subscription<T>)=>{subscribe=next;}};
}
function deliver<T>(listeners: Set<Registration<T>>, event: T): void {
    let failed = false, failure: unknown;
    for (const registration of [...listeners]) {
        if (!listeners.has(registration)) continue;
        try {registration.listener(event);} catch (error) {if (!failed) {failed = true; failure = error;}}
    }
    if (failed) throw failure;
}
