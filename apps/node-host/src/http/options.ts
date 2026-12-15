import { parseArgs } from 'node:util';

export function options(args = process.argv.slice(2)) {
    const parsed = parseArgs({args, tokens:true, options: {
        'auth-mode': {type: 'string'}, 'auth-setup': {type: 'string'}, 'auth-mapping': {type: 'string'},
        root: { type: 'string' }, 'users-dir': {type: 'string'}, 'import-legacy-root': {type: 'string'}, 'import-legacy-auth-dir': {type: 'string'}, sidecar: { type: 'string' }, host: { type: 'string', default: '0.0.0.0' },
        port: { type: 'string', default: '2000' },
        backlog: { type: 'string', default: '4096' },
        static: { type: 'string' }, 'cert-dir': { type: 'string' }, 'cert-host': { type: 'string' },
        'auth-dir': { type: 'string' },
        'create-user-cert': {type: 'string'}, 'init-certs': { type: 'boolean' }, 'audit-file': { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    const seen = new Set<string>();
    for (const token of parsed.tokens) {
        if (token.kind !== 'option' || !['auth-mode','users-dir','auth-setup','auth-mapping','root','host','cert-dir'].includes(token.name)) continue;
        if (seen.has(token.name)) throw Object.assign(new Error('HTTP_AUTH_MODE_CONFLICT'), {code:'HTTP_AUTH_MODE_CONFLICT'});
        seen.add(token.name);
    }
    return parsed.values;
}
