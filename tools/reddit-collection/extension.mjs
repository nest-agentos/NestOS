import {collectReddit} from './archive.mjs';
import {collectWeb} from './web-archive.mjs';

export function createTools({buildTool, z}) {
    const reddit = z.strictObject({
        sources: z.array(z.string().trim().min(1).max(400)).min(1).max(5).default(['redditdev']),
        mode: z.enum(['latest', 'hot', 'search', 'links']).default('latest'),
        query: z.string().trim().max(200).optional(),
        urls: z.array(z.string().url()).max(20).optional(),
        limit: z.number().int().min(1).max(20).default(10),
    });
    const web = z.strictObject({
        site: z.string().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
        mode: z.enum(['search', 'links']).default('search'),
        query: z.string().trim().max(200).optional(),
        urls: z.array(z.string().url()).max(20).optional(),
        limit: z.number().int().min(1).max(20).default(10),
    });
    const make = (name, inputSchema, description, collect) => buildTool({
        name, version: '1', inputSchema, searchHint: description,
        maxResultSizeChars: 4096, interruptBehavior: () => 'cancel', isConcurrencySafe: () => false,
        async description() {return description;},
        async prompt() {return this.description();},
        async call(args, context) {return {data: await collect(inputSchema.parse(args), context)};},
        async reconcile(args, context) {return {status: 'completed', data: await collect(inputSchema.parse(args), context)};},
        mapToolResultToToolResultBlockParam(data, id) {return {type: 'tool_result', tool_use_id: id, content: JSON.stringify(data)};},
    });
    return [make('reddit.collect', reddit, 'Collect public Reddit posts as email archive files from subreddits or public listings.', collectReddit),
        make('web.collect', web, 'Collect public web articles as email archive files from a selected site.', collectWeb)];
}
