import {WORKBENCH_TAG_PAGE_SIZE} from '@nestos/app-contracts';
import type {SessionRepository} from '@nestos/llm-session';
import type {ProjectService} from '../projects/project-service';
import {projectSessionGroups} from '../projects/project-session-groups';
import {isManagementFolder} from '../superadmin/session-access';

// Prime bounded storage pages only. No actor bindings, credentials or decisions are cached.
export function warmWorkbenchNavigation(projects:ProjectService, repository:SessionRepository) {
    return projects.withNavigationSnapshot(async()=>{
        const folders=await repository.listFolders();
        const roots=(await projects.list(folders)).map(project=>project.path);
        const groups=projectSessionGroups(folders,roots);
        const paths=roots.flatMap(root=>groups.get(root)??[]);
        await Promise.all([
            repository.listActiveRootWindow(paths.filter(path=>!isManagementFolder(path)),WORKBENCH_TAG_PAGE_SIZE+2),
            ...paths.filter(isManagementFolder).slice(0,2).map(path=>repository.warmNavigationFolder(path)),
        ]);
    });
}
