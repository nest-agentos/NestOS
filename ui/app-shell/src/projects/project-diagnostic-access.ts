import type {ProjectDiagnosticAccess, ProjectRemoteMount} from '@nestos/app-contracts/services';

export function diagnosticAccessForProject(access:ProjectDiagnosticAccess|undefined,mounts:ProjectRemoteMount[]):ProjectDiagnosticAccess|undefined{
    const mount=mounts.find(item=>item.at==='/');
    if(mount&&access?.projects?.some(project=>project.serverId===mount.serverId&&project.serverProjectId===mount.serverProjectId
        &&project.principalId===mount.authorization?.principalId&&project.alias===mount.alias&&project.root===mount.root))return access;
}
