import type {StartupReadRequest, StartupReadResult} from '@nestos/app-contracts/services';
import {BusError} from '@nestos/appbus/core';
import type {NestosAppBusClient} from './appbus-adapter';

export const APPBUS_PAGES = '/api/v1/bus/pages';

export async function readPageStartup(bus: Pick<NestosAppBusClient, 'request'>, page: string, request: StartupReadRequest,
    signal: AbortSignal): Promise<StartupReadResult> {
    const result = await bus.request('pages.open', {page, read: request}, {signal,priority: 'interactive'});
    if (!result || typeof result !== 'object' || JSON.stringify(result.request) !== JSON.stringify(request))
        throw new BusError({code: 'VERSION_UNSUPPORTED', message: 'Invalid page startup response'});
    if (result.documents?.value && request.documents)
        result.documents = {value: Object.fromEntries(request.documents.map(name => [name, result.documents!.value?.[name]]))};
    return result;
}
