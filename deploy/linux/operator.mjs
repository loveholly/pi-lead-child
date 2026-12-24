import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import qr from 'qrcode-terminal';

const [command, file, url, name, port = '47130'] = process.argv.slice(2);
if (command === 'init' && file) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  console.log('PLC_OPERATOR_PUBLIC_KEY=' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
} else if (command === 'invite' && file && url && name && /^\d{1,5}$/.test(port)) {
  const endpoint = new URL(url).origin;
  if (!endpoint.startsWith('wss://') || endpoint !== url.replace(/\/$/, '')) throw new Error('Use a wss:// origin');
  const nonce = randomBytes(24).toString('hex');
  const time = Date.now();
  const payload = JSON.stringify(['plc-invite-v1', name, endpoint, nonce, time]);
  const signature = sign(null, Buffer.from(payload), readFileSync(file)).toString('base64');
  const response = await fetch('http://127.0.0.1:' + port + '/v1/operator/invite', {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, endpoint, nonce, time, signature }),
  });
  if (!response.ok) throw new Error('Invitation rejected: ' + response.status);
  const result = await response.json();
  if (!result.uri.startsWith('plc-pair://connect?')) throw new Error('Unexpected invitation');
  qr.generate(result.uri, { small: true });
  console.log(result.uri);
} else {
  throw new Error('operator.mjs init KEY | invite KEY wss://host NAME [local-port]');
}
