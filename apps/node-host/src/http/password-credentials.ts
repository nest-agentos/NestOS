import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {z} from 'zod';

export const storedPassword = z.strictObject({algorithm: z.literal('scrypt-v1'),
    salt: z.string().regex(/^[a-f0-9]{32}$/), hash: z.string().regex(/^[a-f0-9]{64}$/)});
export type StoredPassword = z.infer<typeof storedPassword>;
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number, options: object) => Promise<Buffer>;
const dummy = {salt: '0'.repeat(32), hash: '0'.repeat(64)};

async function digest(password: string, salt: string) {
    return derive(password.normalize('NFC'), Buffer.from(salt, 'hex'), 32, {N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024});
}

export function validPassword(value: string): boolean {
    const normalized = value.normalize('NFC');
    return Buffer.byteLength(normalized) <= 1024 && [...normalized].length >= 15 && normalized.trim().length > 0;
}

export async function hashPassword(password: string): Promise<StoredPassword> {
    const salt = randomBytes(16).toString('hex');
    return {algorithm: 'scrypt-v1', salt, hash: (await digest(password, salt)).toString('hex')};
}

export async function matchPassword(password: string, recorded?: StoredPassword): Promise<boolean> {
    const {salt, hash} = recorded ?? dummy;
    const matches = timingSafeEqual(await digest(password, salt), Buffer.from(hash, 'hex'));
    return Boolean(recorded) && matches;
}
