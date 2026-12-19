import {expect, it, vi} from 'vitest';
import type {ProjectDraftConfiguration, ProjectFolder, ProjectService} from '@nestos/app-contracts/services';
import type {SessionDraftControls} from '@nestos/llm-ui-adapter/contracts';
import {bindDraftConfiguration} from '../src/projects/draft-configuration';

const project = {project: {id: 'p'}} as ProjectFolder;
const data: ProjectDraftConfiguration = {projectId: 'p', projects: [{id: 'p', label: 'Project'}], allowed: ['default'],
    targets: {entries: [], issues: []}, profiles: []};

it.each([true, false])('shares draft configuration with the header and refreshes on reactivation (initial %s)', async seed => {
    const read = vi.fn(async () => data);
    const controls = {scope: {id: 'p'}} as SessionDraftControls;
    bindDraftConfiguration(controls, project, {} as ProjectService, undefined, seed ? data : undefined, read);
    const [choices, configuration] = await Promise.all([controls.scope!.choices(), controls.readConfiguration!()]);
    expect(choices).toEqual([{id: 'p', label: 'Project', disabled: false}]);
    expect(configuration.allowed).toEqual(['default']);
    expect(read).toHaveBeenCalledTimes(seed ? 0 : 1);
    read.mockResolvedValueOnce({...data, allowed: []});
    expect((await controls.readConfiguration!()).allowed).toEqual([]);
    expect(read).toHaveBeenCalledTimes(seed ? 1 : 2);
});

it('does not apply another project’s configuration', async () => {
    const controls = {} as SessionDraftControls;
    bindDraftConfiguration(controls, project, {} as ProjectService, undefined, undefined, async () => ({...data, projectId: 'other'}));
    await expect(controls.readConfiguration!()).rejects.toThrow();
});
