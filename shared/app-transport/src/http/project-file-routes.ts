import { APPBUS_API_PREFIX } from './appbus-contract';

export const APPBUS_PROJECT_FILES = `${APPBUS_API_PREFIX}/bus/project-files`;

export const PROJECT_FILE_ROUTES = {
    'query/projectFiles.read': {method: 'GET', suffix: ''},
    'query/projectFiles.stat': {method: 'GET', suffix: '/metadata'},
    'query/projectFiles.readBytes': {method: 'GET', suffix: '/bytes'},
    'query/projectFiles.listAssets': {method: 'GET', suffix: '/attachments'},
    'query/projectFiles.readAsset': {method: 'GET', suffix: '/attachment'},
    'query/projectFiles.readImage': {method: 'GET', suffix: '/image'},
    'command/projectFiles.write': {method: 'PUT', suffix: ''},
    'command/projectFiles.saveReadingPosition': {method: 'PUT', suffix: '/reading-position'},
    'command/projectFiles.rename': {method: 'POST', suffix: '/rename'},
    'command/projectFiles.delete': {method: 'POST', suffix: '/delete'},
    'command/projectFiles.writeAsset': {method: 'PUT', suffix: '/attachment'},
    'command/projectFiles.deleteAssets': {method: 'POST', suffix: '/attachments/delete'},
    'command/projectFiles.pruneUnusedAssets': {method: 'POST', suffix: '/attachments/prune'},
} as const;
