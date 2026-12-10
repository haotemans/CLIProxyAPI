import assert from 'node:assert/strict';
import { newSalt, parseTotp, readEnvelope, seal, totp, unseal, vaultKey } from '../ui/src/twoFactorVault.ts';

function base32(text) {
  const bits = [...text].map(c => c.charCodeAt(0).toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map(part => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(part.padEnd(5, '0'), 2)]).join('');
}
const vectors = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];
const settings = ['12345678901234567890', '12345678901234567890123456789012', '1234567890123456789012345678901234567890123456789012345678901234']
  .map((testKey, i) => parseTotp(`otpauth://totp/Google:demo%40example.test?secret=${base32(testKey)}&algorithm=${['SHA1', 'SHA256', 'SHA512'][i]}&digits=8`));
for (const [time, ...codes] of vectors) {
  assert.deepEqual(await Promise.all(settings.map(({ otp }) => totp(otp, time))), codes);
}
assert.equal(await totp(parseTotp(base32('12345678901234567890')).otp, 59), '287082');
assert.equal(settings[0].issuer, 'Google');
assert.equal(settings[0].account, 'demo@example.test');
assert.throws(() => parseTotp('otpauth://hotp/Google:demo?secret=JBSWY3DPEHPK3PXP'));
assert.throws(() => parseTotp('otpauth://totp/Google:demo?secret=JBSWY3DPEHPK3PXP&secret=JBSWY3DPEHPK3PXP'));
assert.throws(() => parseTotp('otpauth://totp/Google:demo?secret=JBSWY3DPEHPK3PXP&algorithm=__proto__'));
const salt = newSalt();
const key = await vaultKey('vault test passphrase', salt);
assert.equal(key.extractable, false);
const entry = { id: crypto.randomUUID(), service: 'Google', account: 'demo@example.test', type: 'totp', otp: settings[0].otp };
const encrypted = await seal(key, salt, [entry]);
const exported = JSON.stringify(encrypted);
assert.ok(!exported.includes(entry.account) && !exported.includes(entry.otp.secret));
assert.notEqual((await seal(key, salt, [entry])).iv, encrypted.iv);
assert.deepEqual(await unseal(key, readEnvelope(exported)), [entry]);
await assert.rejects(unseal(await vaultKey('another wrong passphrase', salt), encrypted));
const tampered = { ...encrypted, data: (encrypted.data[0] === 'A' ? 'B' : 'A') + encrypted.data.slice(1) };
await assert.rejects(unseal(key, tampered));
assert.throws(() => readEnvelope(JSON.stringify({ ...encrypted, version: 2 })));
console.log('Authenticator: 19 RFC 6238 vectors, URI validation, encrypted round trip, and tamper rejection passed.');
