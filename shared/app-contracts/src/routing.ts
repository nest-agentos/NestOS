/** Pure browser route parsing; no services, presentation catalogs or runtime assembly. */
export {parseSessionRoute} from './session/session-route';
export {resolveBrowserTarget, folderBrowserPath} from './session/browser-routes';
export {remoteSessionPath} from './session/browser-routes';
export {workbenchHash, workbenchHarnessTarget, workbenchSessionProject, workbenchUrlResource} from './session/workbench-url';
export {isProjectDreamResource, projectDreamResource, projectIdFromDreamResource} from './session/workbench-url';
export {workspaceHash, workspaceUrlResource, readableWorkspaceHash} from './workspace-url';
