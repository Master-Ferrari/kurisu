import { cpSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const chatPublic = resolve(repoRoot, 'services', 'amadeus-chat-api', 'public');
const outDir = resolve(__dirname, 'dist');

const framemonoSrc = resolve(chatPublic, 'framemono');
const constantsSrc = resolve(chatPublic, 'modules', 'constants.js');

if (!existsSync(framemonoSrc)) {
  throw new Error(`FrameMono source not found: ${framemonoSrc}`);
}
if (!existsSync(constantsSrc)) {
  throw new Error(`constants.js not found: ${constantsSrc}`);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(resolve(outDir, 'site-assets', 'modules'), { recursive: true });

// Copy static webpage files
cpSync(resolve(__dirname, 'index.html'), resolve(outDir, 'index.html'));
cpSync(resolve(__dirname, 'robots.txt'), resolve(outDir, 'robots.txt'));
cpSync(resolve(__dirname, 'site-assets'), resolve(outDir, 'site-assets'), { recursive: true });

// Copy FrameMono engine + shared constants (themes, fonts, welcome-screen ASCII logo)
cpSync(framemonoSrc, resolve(outDir, 'site-assets', 'framemono'), {
  recursive: true,
  filter: (src) => !src.endsWith('NOTICES.txt') && !src.endsWith('UFL.txt'),
});
cpSync(constantsSrc, resolve(outDir, 'site-assets', 'modules', 'constants.js'));

// Prevent Jekyll from ignoring files/folders
writeFileSync(resolve(outDir, '.nojekyll'), '');

console.log(`Built Amadeus webpage into ${outDir}`);
