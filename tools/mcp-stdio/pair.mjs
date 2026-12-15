import {generateKeyPairSync} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

async function create(file) {
    if (!file || !isAbsolute(file) || process.argv.length !== 3) throw new Error();
    const pair = generateKeyPairSync('ed25519');
    const key = pair.privateKey.export({type:'pkcs8', format:'pem'});
    await writeFile(file, key, {mode:0o600, flag:'wx'});
    process.stdout.write(pair.publicKey.export({format:'jwk'}).x + '\n');
}
await create(process.argv[2]).catch(() => {
    process.stderr.write('MCP_INSTANCE_CREATE_FAILED\n');
    process.exitCode = 1;
});
