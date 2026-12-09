// Tooling for the translations (see l10n/README.md).
//
//   node scripts/i18n.mjs merge      join l10n/fragments/**/*.json into l10n/bundle.l10n.pt-br.json and l10n/webview.pt-br.json
//   node scripts/i18n.mjs check      every t()/tn() key has a translation, placeholders match, no shadowed `t`, package.nls is complete
//   node scripts/i18n.mjs residual   string literals that still look Portuguese and are NOT inside t()/tn() (what is left to convert)
//   node scripts/i18n.mjs keys       the keys found in the code
//
// Keys are the English texts. Host code (src/**/*.ts) uses core/i18n `t`; webview pages (media/*.js) use `window.I18n.t`.
// TypeScript 7 has no compiler API for scripts, so .ts files are stripped of types with esbuild (with a source map, to report the
// original line) and parsed with acorn.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const acorn = require('acorn');
const esbuild = require('esbuild');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LANGS = ['pt-br'];

const walk = (dir, filter) => {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, filter));
    else if (filter(p)) out.push(p);
  }
  return out;
};

const isI18nModule = (p) => /core[\\/]i18n\.ts$/.test(p) || /media[\\/]i18n\.js$/.test(p);
const hostFiles = (root = ROOT) => walk(join(root, 'src'), (p) => p.endsWith('.ts') && !isI18nModule(p));
const webviewFiles = (root = ROOT) => [...walk(join(root, 'media'), (p) => p.endsWith('.js') && !isI18nModule(p)), ...walk(join(root, 'renderer'), (p) => /\.m?js$/.test(p))];

// ---- parsing, with the ORIGINAL line numbers -----------------------------------------------------------------------------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Source map "mappings" → for each generated line, [generatedColumn, originalLine][] (just enough to report original lines). */
function decodeLines(mappings) {
  let origLine = 0;
  return mappings.split(';').map((line) => {
    let genCol = 0;
    const segs = [];
    for (const seg of line.split(',')) {
      if (!seg) continue;
      const nums = [];
      let value = 0;
      let shift = 0;
      for (const ch of seg) {
        const d = B64.indexOf(ch);
        value += (d & 31) << shift;
        if (d & 32) shift += 5;
        else {
          nums.push(value & 1 ? -(value >> 1) : value >> 1);
          value = 0;
          shift = 0;
        }
      }
      genCol += nums[0] ?? 0;
      if (nums.length >= 4) {
        origLine += nums[2];
        segs.push([genCol, origLine]);
      }
    }
    return segs;
  });
}

function parse(file) {
  const raw = readFileSync(file, 'utf8');
  const isTs = file.endsWith('.ts');
  let code = raw;
  let lines = null;
  if (isTs) {
    const out = esbuild.transformSync(raw, { loader: 'ts', target: 'esnext', format: 'esm', sourcefile: file, sourcemap: 'external', charset: 'utf8', legalComments: 'none' });
    code = out.code;
    lines = decodeLines(JSON.parse(out.map).mappings);
  }
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: isTs || file.endsWith('.mjs') ? 'module' : 'script', locations: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
  const lineAt = (node) => {
    const gl = node.loc.start.line - 1;
    const segs = lines?.[gl];
    if (!lines) return node.loc.start.line;
    let best = segs?.[0]?.[1];
    for (const [col, ol] of segs ?? []) if (col <= node.loc.start.column) best = ol;
    return (best ?? gl) + 1;
  };
  return { ast, code, lineAt, rel: relative(ROOT, file).replace(/\\/g, '/') };
}

/** Calls fn(node, ancestors) for every node. */
function visit(node, fn, ancestors = []) {
  fn(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc') continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) if (c && typeof c.type === 'string') visit(c, fn, ancestors);
    if (v && typeof v.type === 'string') visit(v, fn, ancestors);
  }
  ancestors.pop();
}

const patternNames = (p, out = []) => {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p);
  else if (p.type === 'ObjectPattern') for (const x of p.properties) patternNames(x.type === 'RestElement' ? x.argument : x.value, out);
  else if (p.type === 'ArrayPattern') for (const x of p.elements) patternNames(x, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  return out;
};

/** What a scope node declares (parameters, let/const/var and functions/classes directly in it, imports). */
function declarations(node) {
  const out = [];
  const fromStatements = (body) => {
    for (const s of body) {
      if (s.type === 'VariableDeclaration') for (const d of s.declarations) for (const id of patternNames(d.id)) out.push({ id, via: d });
      else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id) out.push({ id: s.id, via: s });
      else if (s.type === 'ImportDeclaration') for (const sp of s.specifiers) out.push({ id: sp.local, via: sp, source: s.source.value });
    }
  };
  if (node.type === 'Program') fromStatements(node.body);
  else if (node.type === 'BlockStatement') fromStatements(node.body);
  else if (/Function/.test(node.type)) {
    for (const p of node.params) for (const id of patternNames(p)) out.push({ id, via: node });
    if (node.type === 'FunctionExpression' && node.id) out.push({ id: node.id, via: node });
  } else if (node.type === 'CatchClause' && node.param) for (const id of patternNames(node.param)) out.push({ id, via: node });
  else if ((node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration') || ((node.type === 'ForOfStatement' || node.type === 'ForInStatement') && node.left.type === 'VariableDeclaration')) {
    const decl = node.type === 'ForStatement' ? node.init : node.left;
    for (const d of decl.declarations) for (const id of patternNames(d.id)) out.push({ id, via: d });
  }
  return out;
}

const keyOf = (n) => (n && n.type === 'Literal' && typeof n.value === 'string' ? n.value : n && n.type === 'TemplateLiteral' && n.expressions.length === 0 ? n.quasis[0].value.cooked : undefined);

/** Keys of every t()/tn() call, the calls whose key is not a literal, and the calls where `t`/`tn` is not the translation function. */
export function scan(files) {
  const keys = new Map(); // key → ["file:line"...]
  const problems = [];
  for (const file of files) {
    const { ast, code, lineAt, rel } = parse(file);
    visit(ast, (node, ancestors) => {
      if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || (node.callee.name !== 't' && node.callee.name !== 'tn')) return;
      const name = node.callee.name;
      const where = `${rel}:${lineAt(node)}`;
      for (let i = 0; i < (name === 'tn' ? 2 : 1); i++) {
        const text = keyOf(node.arguments[i]);
        if (text === undefined) problems.push(`${where}: ${name}() argument ${i + 1} must be a plain string literal (no variable, no +, no \${})`);
        else keys.set(text, [...(keys.get(text) ?? []), where]);
      }
      // which `t` is this? the nearest declaration must be the import from core/i18n or a destructuring of window.I18n
      let found;
      for (let i = ancestors.length - 1; i >= 0 && !found; i--) found = declarations(ancestors[i]).find((d) => d.id.name === name);
      if (!found) problems.push(`${where}: "${name}" is not declared (import it from core/i18n, or destructure window.I18n)`);
      else {
        const viaImport = found.via.type === 'ImportSpecifier' && /i18n/.test(String(found.source));
        const viaI18n = found.via.type === 'VariableDeclarator' && found.via.init && /I18n/.test(code.slice(found.via.init.start, found.via.init.end));
        if (!viaImport && !viaI18n) problems.push(`${where}: "${name}" here is a local variable/parameter, not the translation function (rename the local)`);
      }
    });
  }
  return { keys, problems };
}

const placeholders = (s) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',');

function loadFragments(kind, root = ROOT) {
  const dir = join(root, 'l10n', 'fragments', kind);
  const merged = {};
  const origin = {};
  const conflicts = [];
  for (const f of walk(dir, (p) => p.endsWith('.json')).sort()) {
    let data;
    try {
      data = JSON.parse(readFileSync(f, 'utf8'));
    } catch (e) {
      conflicts.push(`${relative(root, f)}: invalid JSON (${e.message})`);
      continue;
    }
    for (const [k, v] of Object.entries(data)) {
      if (k in merged && merged[k] !== v) conflicts.push(`"${k}": different translations in ${origin[k]} and ${relative(root, f)}`);
      else {
        merged[k] = v;
        origin[k] = relative(root, f);
      }
    }
  }
  return { merged, conflicts };
}

const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export function merge(root = ROOT) {
  const errors = [];
  for (const [kind, out] of [['host', 'bundle.l10n'], ['webview', 'webview']]) {
    const { merged, conflicts } = loadFragments(kind, root);
    errors.push(...conflicts);
    for (const lang of LANGS) {
      mkdirSync(join(root, 'l10n'), { recursive: true });
      writeFileSync(join(root, 'l10n', `${out}.${lang}.json`), JSON.stringify(sorted(merged), null, 2) + '\n');
    }
  }
  return errors;
}

export function check(root = ROOT) {
  const errors = [];
  const warnings = [];
  const host = scan(hostFiles(root));
  const web = scan(webviewFiles(root));
  errors.push(...host.problems, ...web.problems);
  for (const [kind, used] of [['host', host.keys], ['webview', web.keys]]) {
    const { merged, conflicts } = loadFragments(kind, root);
    errors.push(...conflicts);
    for (const [key, where] of used) {
      if (!(key in merged)) errors.push(`missing pt-br translation (${kind}): ${JSON.stringify(key)} at ${where[0]}`);
    }
    for (const [key, value] of Object.entries(merged)) {
      if (placeholders(key) !== placeholders(value)) errors.push(`placeholders differ (${kind}): ${JSON.stringify(key)} → ${JSON.stringify(value)}`);
      if (!used.has(key)) warnings.push(`unused translation (${kind}): ${JSON.stringify(key)}`);
      else if (value === key && /[a-z]{3,} [a-z]{3,}/i.test(key)) warnings.push(`not translated (${kind}): ${JSON.stringify(key)}`);
    }
    // the merged bundle on disk must be current (VS Code reads it, not the fragments)
    const file = join(root, 'l10n', `${kind === 'host' ? 'bundle.l10n' : 'webview'}.pt-br.json`);
    if (!existsSync(file)) errors.push(`${relative(root, file)} does not exist (run: node scripts/i18n.mjs merge)`);
    else if (JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) !== JSON.stringify(sorted(merged))) errors.push(`${relative(root, file)} is out of date (run: node scripts/i18n.mjs merge)`);
  }
  // package.json %keys% against package.nls*.json
  const pkgText = readFileSync(join(root, 'package.json'), 'utf8');
  const nlsKeys = new Set([...pkgText.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]));
  for (const [file, label] of [['package.nls.json', 'English'], ['package.nls.pt-br.json', 'pt-br']]) {
    const p = join(root, file);
    if (!existsSync(p)) {
      errors.push(`${file} does not exist`);
      continue;
    }
    const data = JSON.parse(readFileSync(p, 'utf8'));
    for (const k of nlsKeys) if (!(k in data)) errors.push(`${file} (${label}): missing "${k}" used in package.json`);
    for (const k of Object.keys(data)) if (!nlsKeys.has(k)) warnings.push(`${file}: "${k}" is not used in package.json`);
  }
  return { errors, warnings };
}

// ---- Portuguese that is still in the code -------------------------------------------------------------------------------
const ACCENT = /[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/;
const WORDS = new Set(('não nao uma para com sem linha linhas coluna colunas tabela tabelas banco bancos conexão conexao conexões erro chave chaves valor valores dados arquivo arquivos abrir salvar cancelar copiar ' +
  'nenhum nenhuma mais ainda porque quando tente use digite escolha informe precisa deve foi são está pode alterações selecione exportar carregando falhou inválido obrigatório senha usuário servidor porta ' +
  'gravar gravada gravado apagar excluir inserir editar mostrar fechar voltar tipo nome padrão opção opções desligada ligada somente leitura consulta resultado resultados página páginas esquema esquemas').split(' '));
const looksPortuguese = (text) => ACCENT.test(text) || text.toLowerCase().split(/[^a-zà-ú]+/).some((w) => WORDS.has(w));

export function residual(files) {
  const out = [];
  for (const file of files) {
    const { ast, lineAt, rel } = parse(file);
    const inside = (ancestors) => ancestors.some((a) => (a.type === 'CallExpression' && a.callee.type === 'Identifier' && (a.callee.name === 't' || a.callee.name === 'tn')) || a.type === 'ImportDeclaration');
    visit(ast, (node, ancestors) => {
      let text;
      if (node.type === 'Literal' && typeof node.value === 'string') text = node.value;
      else if (node.type === 'TemplateElement') text = node.value.cooked ?? node.value.raw;
      if (text === undefined || text.trim().length < 2 || !looksPortuguese(text) || inside(ancestors)) return;
      const parent = ancestors[ancestors.length - 1];
      if (parent && parent.type === 'Property' && parent.key === node) return; // an object key, not a text
      out.push(`${rel}:${lineAt(node)}: ${JSON.stringify(text.length > 110 ? text.slice(0, 110) + '…' : text)}`);
    });
  }
  return out;
}

// ---- CLI --------------------------------------------------------------------------------------------------------------------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const paths = rest.filter((a) => !a.startsWith('--')).map((p) => resolve(p));
  const expand = (list) => list.flatMap((p) => (statSync(p).isDirectory() ? walk(p, (f) => /\.(ts|js)$/.test(f) && !isI18nModule(f)) : [p]));
  if (cmd === 'merge') {
    const errors = merge();
    for (const e of errors) console.error('✖ ' + e);
    console.log(errors.length ? `merge with ${errors.length} conflict(s)` : 'merged l10n/bundle.l10n.pt-br.json and l10n/webview.pt-br.json');
    process.exit(errors.length ? 1 : 0);
  } else if (cmd === 'check') {
    const { errors, warnings } = check();
    for (const e of errors) console.error('✖ ' + e);
    if (process.argv.includes('--warnings')) for (const w of warnings) console.warn('! ' + w);
    console.log(`${errors.length} error(s), ${warnings.length} warning(s)${warnings.length && !process.argv.includes('--warnings') ? ' (--warnings lists them)' : ''}`);
    process.exit(errors.length ? 1 : 0);
  } else if (cmd === 'residual') {
    const found = residual(paths.length ? expand(paths) : [...hostFiles(), ...webviewFiles()]);
    for (const line of found) console.log(line);
    console.log(`${found.length} literal(s) that still look Portuguese`);
  } else if (cmd === 'keys') {
    const { keys, problems } = scan(paths.length ? expand(paths) : [...hostFiles(), ...webviewFiles()]);
    for (const [k, where] of keys) console.log(`${where[0]}\t${JSON.stringify(k)}`);
    for (const p of problems) console.error('✖ ' + p);
  } else {
    console.log('usage: node scripts/i18n.mjs merge | check [--warnings] | residual [paths...] | keys [paths...]');
    process.exit(2);
  }
}
