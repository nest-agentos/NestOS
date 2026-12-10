import {readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';

function readHealth(response, version, settle) {
    let text = '';
    response.on('data', chunk => {
        text += chunk;
        if (text.length <= 4096) return;
        settle('HTTPD_HEALTH_RESPONSE_TOO_LARGE');
        response.destroy();
    });
    response.on('error', () => settle('HTTPD_HEALTH_RESPONSE_INTERRUPTED'));
    response.on('end', () => {
        if (response.statusCode !== 200) return settle('HTTPD_HEALTH_HTTP_STATUS', {status: response.statusCode});
        let value;
        try {value = JSON.parse(text);} catch {return settle('HTTPD_HEALTH_RESPONSE_INVALID');}
        if (value?.ready !== true) return settle('HTTPD_HEALTH_NOT_READY');
        if (value.version !== version) return settle('HTTPD_HEALTH_VERSION_MISMATCH');
        settle();
    });
}

function probeHealth(url, tls, version, onFailure) {
    return new Promise(resolve => {
        let finished = false;
        const settle = (code, details) => {
            if (finished) return;
            finished = true;
            if (code) onFailure?.({code, ...details});
            resolve(!code);
        };
        const signal = AbortSignal.timeout(1500);
        const transport = url.protocol === 'https:' ? https : http;
        const request = transport.get(url, {...tls, signal, agent: false}, response => readHealth(response, version, settle));
        request.on('error', error => settle(signal.aborted ? 'HTTPD_HEALTH_PROBE_TIMEOUT' : 'HTTPD_HEALTH_CONNECTION_FAILED',
            error.code ? {transportCode: error.code} : undefined));
    });
}

export function launchHealth(root,args,mode) {
    const flag=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
    const configFile=flag('--config')||path.join(root,'nestos.json');
    const config=existsSync(configFile)?JSON.parse(readFileSync(configFile,'utf8')):{};
    const settings=config.http?.launcher?.health??{},directory=flag('--cert-dir')||config.http?.certDir||path.join(os.homedir(),'.config/nestos/http-certs');
    const url=new URL(settings.url||`https://127.0.0.1:${flag('--port')||config.http?.port||(mode==='dev'?2001:2000)}/api/health`);
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/api/health')throw new Error('HTTPD_HEALTH_CONFIG_INVALID');
    const tls=url.protocol==='https:'?Object.fromEntries([['ca','ca.crt'],['cert','client.crt'],['key','client.key']].map(([key,file])=>[key,readFileSync(settings[key]||path.join(directory,file))])):{};
    const timeoutMs=settings.timeoutMs??120000;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>300000)throw new Error('HTTPD_HEALTH_CONFIG_INVALID');
    const probe=(version,onFailure)=>probeHealth(url,tls,version,onFailure);
    probe.timeoutMs=timeoutMs;return probe;
}
