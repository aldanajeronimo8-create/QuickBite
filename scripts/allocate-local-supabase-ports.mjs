import { createServer } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function reserveEphemeralPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '0.0.0.0', port: 0, exclusive: true }, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise((resolve) => server.close(resolve));
    throw new Error('Could not allocate an ephemeral local Supabase port.');
  }
  const port = address.port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = path.join(projectRoot, 'supabase', 'config.jsonc');
const config = await readFile(configPath, 'utf8');
const dbBlockMatch = config.match(/("db"\s*:\s*\{)([\s\S]*?)(\n\s*\})/);
if (!dbBlockMatch) throw new Error('Could not locate the Supabase db configuration block.');

const dbPort = await reserveEphemeralPort();
let shadowPort = await reserveEphemeralPort();
while (shadowPort === dbPort) shadowPort = await reserveEphemeralPort();

let dbBlock = dbBlockMatch[2];
if (!/"port"\s*:\s*\d+/.test(dbBlock) || !/"shadow_port"\s*:\s*\d+/.test(dbBlock)) {
  throw new Error('Supabase db.port or db.shadow_port is missing from config.jsonc.');
}
dbBlock = dbBlock.replace(/("port"\s*:\s*)\d+/, `$1${dbPort}`);
dbBlock = dbBlock.replace(/("shadow_port"\s*:\s*)\d+/, `$1${shadowPort}`);
await writeFile(configPath, config.replace(dbBlockMatch[0], `${dbBlockMatch[1]}${dbBlock}${dbBlockMatch[3]}`));

if (process.env.GITHUB_ENV) {
  await writeFile(
    process.env.GITHUB_ENV,
    `SUPABASE_LOCAL_DB_PORT=${dbPort}\nSUPABASE_LOCAL_DB_SHADOW_PORT=${shadowPort}\n`,
    { flag: 'a' },
  );
}
console.log(`Allocated isolated Supabase database ports: db=${dbPort}, shadow=${shadowPort}`);
