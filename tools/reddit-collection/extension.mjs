import {collectReddit} from './archive.mjs';
import {redditConnection, redditDataListing} from './reddit-listing.mjs';
import {collectWeb} from './web-archive.mjs';

export function createTools({buildTool, z, connections}) {
    connections?.register(redditConnection);
    const reddit = z.strictObject({
        sources: z.array(z.string().trim().min(1).max(400)).min(1).max(5).default(['redditdev']),
        mode: z.enum(['hot', 'search', 'links']).default('hot'),
        query: z.string().trim().max(200).optional(),
        urls: z.array(z.string().url()).max(20).optional(),
        replaceExisting: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).default(50),
        connection: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/).optional(),
        minAgeMinutes: z.number().int().min(0).max(10079).optional(),
        maxAgeMinutes: z.number().int().min(1).max(10080).optional(),
        minComments: z.number().int().min(1).max(1_000_000).optional(),
    });
    const web = z.strictObject({
        site: z.string().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
        mode: z.enum(['search', 'links']).default('search'),
        query: z.string().trim().max(200).optional(),
        urls: z.array(z.string().url()).max(20).optional(),
        replaceExisting: z.boolean().optional(),
        limit: z.number().int().min(1).max(20).default(10),
    });
    const make = (name, inputSchema, description, collect) => buildTool({
        name, version: '1', inputSchema, searchHint: description,
        maxResultSizeChars: 4096, interruptBehavior: () => 'cancel', isConcurrencySafe: () => name === 'web.collect',
        async description() {return description;},
        async prompt() {return this.description();},
        async call(args, context) {return {data: await collect(inputSchema.parse(args), context)};},
        async reconcile(args, context) {return {status: 'completed', data: await collect(inputSchema.parse(args), context)};},
        mapToolResultToToolResultBlockParam(data, id) {return {type: 'tool_result', tool_use_id: id, content: JSON.stringify(data)};},
    });
    const collect = (args, context) => collectReddit(args, context, undefined,
        () => redditDataListing(connections, args.connection, context.signal, undefined, context));
    return [make('reddit.collect', reddit, 'Collect up to 50 Hot posts per batch. Update the email with the same Reddit ID. For filtered Hot posts supply minAgeMinutes, maxAgeMinutes, minComments and optionally a Reddit Data API connection.', collect),
        make('web.collect', web, 'Collect public web articles as email archive files from a selected site.', collectWeb)];
}
