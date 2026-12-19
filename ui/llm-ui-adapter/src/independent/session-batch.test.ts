import {beforeAll, it, expect} from 'vitest';
import {ensureLocaleDomain} from '@nestos/common';
import {batchPart} from './session-batch';

beforeAll(() => ensureLocaleDomain('superadmin'));

const group={index:0,offset:0,count:10,state:'completed',childSessionId:'child-1',startedAt:1000,updatedAt:13000};
const batch={tool:'session_batch',batchId:'sb-'+'a'.repeat(32),completed:1,total:1,failed:0,unknown:0,cancelled:0};
function render(row:object,extra={}) {
    const part=batchPart(JSON.stringify({...batch,groups:[row],...extra}),{name:'Overview',startTime:1000,endTime:17000});
    return part?.kind==='markdown'?part.text:'';
}
it('projects finished group previews as text and uses only host child routes',()=>{
    const text=render(group,{previews:{0:'Topic ` [x](https://example.org) <img>\n# link'}});
    expect(text).toContain('Overview');
    expect(text).toContain('child-1');
    expect(text).toContain('12');
    expect(text).toContain('16');
    expect(text).toContain('`Topic [x](https://example.org) img # link`');
    expect(render({...group,state:'reading'},{previews:['not ready']})).not.toContain('not ready');
});
it('accepts labeled historical summaries and rejects invalid routes',()=>{
    const row={...group,childSessionId:'bad](javascript:foo)',summary:'finding'};
    expect(render(row)).not.toContain('finding');
    const text=render({...row,source:'analysis_child',trust:'untrusted'});
    expect(text).toContain('finding');
    expect(text).not.toContain('javascript');
});
