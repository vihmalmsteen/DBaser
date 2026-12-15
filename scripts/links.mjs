// Confere os links relativos dos Markdown do projeto (README*.md e docs/*.md): o arquivo existe e, quando há `#âncora`, o título dela existe
// no arquivo de destino (com a regra de âncoras do GitHub). Rodar: `node scripts/links.mjs` (sai com erro se algum link estiver quebrado).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [...readdirSync(ROOT).filter((f) => /^README.*\.md$/.test(f)), ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

/** A âncora que o GitHub gera para um título. */
const slug = (h) => h.trim().toLowerCase().replace(/`/g, '').replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, '$1').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');

const anchors = new Map();
function anchorsOf(file) {
  if (anchors.has(file)) return anchors.get(file);
  const set = new Set();
  const counts = new Map();
  let fence = false;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^```/.test(line)) fence = !fence;
    const m = !fence && /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!m) continue;
    const base = slug(m[1]);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    set.add(n === 0 ? base : `${base}-${n}`);
  }
  anchors.set(file, set);
  return set;
}

let bad = 0;
let total = 0;
for (const rel of files) {
  const file = join(ROOT, rel);
  let fence = false;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^```/.test(line)) fence = !fence;
    if (fence) return;
    const noCode = line.replace(/`[^`]*`/g, '');
    for (const m of noCode.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(?:href|src)="([^"]+)"/g)) {
      const target = m[1] ?? m[2];
      if (!target || /^(https?:|mailto:|data:)/.test(target)) continue;
      total++;
      const [pathPart, hash] = target.split('#');
      const dest = pathPart === '' ? file : resolve(dirname(file), decodeURI(pathPart));
      const where = `${rel}:${i + 1}`;
      if (!existsSync(dest)) { console.error(`${where}: arquivo não existe: ${target}`); bad++; continue; }
      if (hash !== undefined && hash !== '' && statSync(dest).isFile() && dest.endsWith('.md') && !anchorsOf(dest).has(decodeURI(hash))) {
        console.error(`${where}: âncora não existe em ${relative(ROOT, dest).replace(/\\/g, '/')}: #${hash}`);
        bad++;
      }
    }
  });
}
console.log(`${total} links conferidos em ${files.length} arquivos, ${bad} quebrados`);
if (bad) process.exit(1);
