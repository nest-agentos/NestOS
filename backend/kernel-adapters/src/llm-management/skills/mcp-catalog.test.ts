import {expect,it,vi} from 'vitest';
import {boundedPage,CatalogReader} from './mcp-catalog';
import {resourceSlice} from '../../tool/mcp-resource-slice';

it('returns complete JSON within 8 KiB even for verbose multilingual metadata', () => {
    const entries = Array.from({length:120}, (_, i) => ({uri:'test://'+i, name:'R'+i, description:'描述'.repeat(4096)}));
    let offset = 0;
    while (offset < entries.length) {
        const page = boundedPage(entries,0,{kind:'resources',limit:50,offset},false);
        expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThanOrEqual(8192);
        expect(page.items[0].uri).toBe('test://'+offset);
        offset += page.items.length;
        expect(page.nextOffset).toBe(offset === entries.length ? undefined : offset);
    }
});

it('detects repeated remote cursors and honors cancellation', async () => {
    const reader = new CatalogReader();
    const request = vi.fn(async () => ({resources:[], nextCursor:'repeat'}));
    const query = {kind:'resources' as const,limit:20,offset:0};
    await expect(reader.read({request} as never,query,300)).rejects.toThrow('MCP_CATALOG_CURSOR_REPEATED');
    await expect(reader.read({request} as never,{...query,signal:AbortSignal.abort()},300)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
});

it('round-trips large text across UTF-8 and JSON escape boundaries', () => {
    const text = '😀中文"\n'.repeat(2400);
    let offset = 0, joined = '';
    do {
        const output = resourceSlice({contents:[{text}]},offset);
        expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(8192);
        const page = JSON.parse(output);
        joined += page.text; offset = page.nextByteOffset;
    } while (offset);
    expect(joined).toBe(text);
    expect(() => resourceSlice({contents:[{text}]},1)).toThrow('MCP_RESOURCE_OFFSET_INVALID');
});

it('rejects a changed document before stitching another page', () => {
    const first = JSON.parse(resourceSlice({contents:[{text:'x'.repeat(10000)}]},0));
    expect(() => resourceSlice({contents:[{text:'y'.repeat(10000)}]},first.nextByteOffset,first.digest))
        .toThrow('MCP_RESOURCE_CHANGED');
});

it('resumes inside the closest server page and discards invalidated positions', async () => {
    const reader = new CatalogReader();
    const request = vi.fn(async ({params}:{params:{cursor?:string}}) => params.cursor ?
        {resources:[{uri:'b'},{uri:'c'}]} : {resources:[{uri:'a'}], nextCursor:'second'});
    const read = (offset:number) => reader.read({request} as never,{kind:'resources',limit:1,offset},300);
    await read(0);
    expect((await read(2)).items[0].uri).toBe('c');
    expect(request).toHaveBeenCalledTimes(2);
    reader.clear();
    await read(2);
    expect(request).toHaveBeenCalledTimes(4);
});
