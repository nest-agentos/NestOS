import {z} from 'zod/v4';

/** Construct the runtime validator from the same JSON schema advertised to the provider. */
export function compileToolInput(schema: Record<string,unknown>) {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
}
