// @vitest-environment jsdom
import {expect,it,vi} from 'vitest';
import {ProviderSettingsEditor} from '@nestos/llm-ui-adapter/settings';

it('manages only the selected provider through saved connection and host deletion ports', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const provider = {id:'deepseek',name:'DeepSeek',implementation:'openai-compatible',baseURL:'https://example.org',
        models:[{id:'chat',name:'Chat',category:'chat'}]};
    const connection = {id:'c1',name:'First',providerId:'deepseek',model:'chat',tiers:{optimal:'chat'},protocol:'openai'};
    const requestDelete = vi.fn(), testConnection = vi.fn(async () => ({success:true,message:'verified'}));
    const service = {getProviders:()=>[provider],getFullProvider:()=>provider,testConnection,
        getConnections:async()=>[connection,{...connection,providerId:'other'}],getFullConnection:async()=>connection};
    const editor = new ProviderSettingsEditor(root,service as never,{target:{kind:'entity',entityType:'provider',id:'deepseek'},
        hostContext:{requestDelete}} as never);
    await editor.render();
    const click = (key:string) => root.querySelector<HTMLButtonElement>('[data-connection-action="'+key+'"]')!.click();
    await vi.waitFor(()=>expect(root.querySelectorAll('.provider-settings__connection')).toHaveLength(1));
    click('provider.protocol.testConnection');
    await vi.waitFor(()=>expect(root.querySelector('output')?.textContent).toContain('verified'));
    expect(testConnection).toHaveBeenCalledWith({provider:'deepseek',model:'chat',protocol:'openai'});
    click('action.delete');
    expect(requestDelete).toHaveBeenCalledWith([{kind:'entity',entityType:'connection',id:'c1'}]);
    await Promise.resolve();
    click('personalModels.add');
    expect(document.querySelector<HTMLSelectElement>('#conn-provider')?.value).toBe('deepseek');
    await editor.destroy();
});
