import fs from 'node:fs';
import path from 'node:path';

export default function handler(_request, response) {
  try {
    const faviconPath = path.join(process.cwd(), 'public', 'ritena-icon.png');
    const favicon = fs.readFileSync(faviconPath);
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.status(200).send(favicon);
  } catch (error) {
    console.error('Ritena favicon could not be read', error);
    response.status(500).end();
  }
}
