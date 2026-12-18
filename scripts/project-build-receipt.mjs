import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

let receipt;
for await (const line of createInterface({input: process.stdin})) {
    if (!line.startsWith('{')) continue;
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    if (value.operation === 'httpd.build' && value.result === 'success') receipt = value;
}
const version = receipt?.version;
if (typeof version !== 'string' || !/^\d{8}T\d{6}-[a-f0-9]{8}(-dirty)?$/.test(version))
    throw new Error('PROJECT_BUILD_RECEIPT_MISSING');
const path = 'release/httpd/' + version + '/release.json';
if (receipt.evidence?.path !== path) throw new Error('PROJECT_BUILD_PATH_MISMATCH');
const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
if (receipt.evidence.sha256 !== sha256) throw new Error('PROJECT_BUILD_DIGEST_MISMATCH');
writeFileSync(join(process.env.CODEMCP_OUTPUT_DIR, 'build.json'),
    JSON.stringify({version, path, sha256}) + '\n', {flag: 'wx', mode: 0o600});
