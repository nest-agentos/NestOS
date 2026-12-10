import {createHash, randomUUID} from 'node:crypto';
import {AUTHENTICATED_USER_HINT} from '@nestos/app-contracts/user-permissions';
import type {AuditPort} from '../logging/audit-log';
import {connectionId} from '../logging/connection-diagnostics';
import {validUserId} from './certificates';
import {readBytes} from './http-response';
import type {IncomingMessage, ServerResponse} from './message-types';
import {passwordConnection, type PasswordSessions} from './password-sessions';

const clearIdentity = `try{sessionStorage.removeItem(${JSON.stringify(AUTHENTICATED_USER_HINT)})}catch{}`;
const scriptHash = createHash('sha256').update(clearIdentity).digest('base64');

export function redirect(response: ServerResponse, target: '/' | '/login', cookie?: string): void {
    response.writeHead(303, {Location: target, 'Cache-Control': 'no-store', ...(cookie ? {'Set-Cookie': cookie} : {})});
    response.end();
}

export async function passwordLoginPage(request: IncomingMessage, response: ServerResponse, sessions: PasswordSessions,
    audit: AuditPort, logout: boolean, onLogin?: (id: string) => void): Promise<void> {
    if (request.method === 'GET') return page(response, 200, logout);
    if (request.method !== 'POST') return page(response, 405, logout);
    if (!sameOrigin(request)) return page(response, 403, logout, '请从本站页面重新提交。');
    if (logout) return redirect(response, '/login', sessions.signOut(request.headers.cookie, passwordConnection(request)));
    if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return page(response, 400, false);
    const form = new URLSearchParams((await readBytes(request, undefined, 8192)).toString('utf8'));
    const userId = form.get('userId'), password = form.get('password');
    if (!validUserId(userId) || password === null || Buffer.byteLength(password) > 1024) return page(response, 401, false, '账号或密码有误。');
    const remember = form.get('remember') === '1';
    const started = Date.now(), result = await sessions.signIn(userId, password, request.socket.remoteAddress ?? 'unknown', remember);
    audit.write({event: result.state === 'accepted' ? 'auth.accepted' : 'auth.rejected', operation: 'password.authenticate',
        operationId: randomUUID(), stage: 'login', result: result.state, code: result.state === 'accepted' ? undefined : `PASSWORD_LOGIN_${result.state.toUpperCase()}`,
        userId, remoteAddress: request.socket.remoteAddress, connectionId: connectionId(request), durationMs: Date.now() - started});
    if (result.state === 'accepted') {
        redirect(response, '/', result.header);
        onLogin?.(userId);
        return;
    }
    if (result.state === 'throttled') return page(response, 429, false, '登录尝试过于频繁，请稍后再试。');
    page(response, 401, false, '账号或密码有误。');
}

function sameOrigin(request: IncomingMessage): boolean {
    return request.headers.origin === `https://${request.headers[':authority'] ?? request.headers.host}`
        && request.headers['sec-fetch-site'] !== 'cross-site';
}

function page(response: ServerResponse, status: number, logout: boolean, message = ''): void {
    const title = logout ? '退出 NestOS' : '登录 NestOS';
    const fields = logout ? '' : `<label>账号<input name="userId" autocomplete="username" required maxlength="64" autofocus></label>
<label>密码<input name="password" type="password" autocomplete="current-password" required maxlength="1024"></label>
<label class="remember"><input name="remember" type="checkbox" value="1" aria-describedby="remember-hint">在此设备保持登录</label>
<p id="remember-hint" class="hint">最多保持 12 小时。公共电脑请勿勾选，使用完毕后退出登录。</p>`;
    response.writeHead(status, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin'});
    response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>html{color-scheme:light dark;font:16px system-ui}body{margin:0;min-height:100svh;display:grid;place-items:center}main{width:min(22rem,calc(100vw - 3rem))}form,label{display:grid;gap:.65rem}form{gap:1rem}input,button{font:inherit;padding:.65rem;border:1px solid GrayText;border-radius:.4rem}button{cursor:pointer}h1{font-size:1.5rem}p{line-height:1.5}.remember{display:flex;align-items:center}.remember input{margin:0}.hint{margin:-.5rem 0 0;font-size:.875rem}</style>
<main><h1>${title}</h1>${message ? `<p role="alert">${message}</p>` : ''}<form method="post" action="${logout ? '/logout' : '/login'}">${fields}<button>${logout ? '退出登录' : '登录'}</button></form></main>${logout ? '' : `<script>${clearIdentity}</script>`}</html>`);
}
