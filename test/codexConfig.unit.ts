// O DBaser no `config.toml` do Codex: só o trecho do DBaser muda, o resto do arquivo continua como a pessoa escreveu, e o que não dá para
// editar com segurança é recusado sem gravar nada (o Codex nem abre com um arquivo errado).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from 'smol-toml';
import { codexHome, codexSnippet, connectCodex, withDbaser } from '../src/core/codexConfig';

const SERVER = { url: 'http://127.0.0.1:47317/mcp', token: 'tok_A-1' };
const own = (text: string) => (parse(text).mcp_servers as Record<string, Record<string, unknown>>).dbaser!;
const BLOCK = `[mcp_servers.dbaser]
url = "http://127.0.0.1:47317/mcp"
tool_timeout_sec = 600

[mcp_servers.dbaser.http_headers]
Authorization = "Bearer tok_A-1"
`;
const MINE = `# minha configuração
model = "x"   # comentário no fim da linha
notify = [
  "[mcp_servers.dbaser]",  # parece um cabeçalho, mas é um texto de uma lista
  'b',
]
nota = """
[mcp_servers.dbaser]
url = "isto é texto" \\"""
"""
literal = '''
[mcp_servers.dbaser]
''''

[mcp_servers.outro]
command = "npx"
args = ["-y", "x"]
`;

describe('config.toml do Codex', () => {
  it('arquivo vazio ou que não existe: só o trecho do DBaser', () => {
    assert.equal(withDbaser('', SERVER), BLOCK);
    assert.equal(codexSnippet(SERVER), BLOCK);
  });

  it('acrescenta no fim e não toca no resto, nem no que só parece um cabeçalho', () => {
    assert.equal(withDbaser(MINE, SERVER), `${MINE}\n${BLOCK}`);
    assert.equal(withDbaser('a = 1', SERVER), `a = 1\n\n${BLOCK}`);
  });

  it('de novo com os mesmos dados não muda nada; com outra porta e outro token, só eles', () => {
    const once = withDbaser(MINE, SERVER);
    assert.equal(withDbaser(once, SERVER), once);
    const other = withDbaser(once, { url: 'http://127.0.0.1:5000/mcp', token: 'novo' });
    assert.equal(other, once.replace('47317', '5000').replace('tok_A-1', 'novo'));
  });

  it('no meio do arquivo: fica no lugar, e o comentário da tabela seguinte continua com ela', () => {
    const text = `[mcp_servers.dbaser]\nurl = "http://127.0.0.1:1/mcp"\n[mcp_servers.dbaser.http_headers] # antigo\nAuthorization = "Bearer velho"\n\n# as minhas pastas\n[projects.'c:\\a']\ntrust_level = "trusted"\n`;
    assert.equal(withDbaser(text, SERVER), `${BLOCK}\n# as minhas pastas\n[projects.'c:\\a']\ntrust_level = "trusted"\n`);
    assert.match(withDbaser('[mcp_servers.dbaser]\nurl = "http://x"\n[z]\na = 1\n', SERVER), /tok_A-1"\n\n\[z\]\na = 1\n$/);
  });

  it('tabelas do DBaser separadas por outras viram uma só', () => {
    const text = '[mcp_servers.dbaser.http_headers]\nauthorization = "Bearer velho"\nX-Meu = "1"\n\n[outra]\na = 1\n\n[mcp_servers."dbaser"]\nurl = "http://x"\n\n[fim]\nb = 2\n';
    const out = withDbaser(text, SERVER);
    assert.equal(out.match(/\[mcp_servers\.dbaser\]/g)?.length, 1);
    assert.deepEqual({ ...(own(out).http_headers as object) }, { 'X-Meu': '1', Authorization: 'Bearer tok_A-1' });
    assert.equal(parse(out).fim !== undefined && parse(out).outra !== undefined, true);
  });

  it('o que a pessoa ajustou no servidor fica; o que é de outro jeito de conectar sai', () => {
    const text = '[mcp_servers.dbaser]\ncommand = "node"\nargs = ["x"]\nenabled = false\nbearer_token_env_var = "T"\ntool_timeout_sec = 60\ndisabled_tools = ["export_query"]\n\n[mcp_servers.dbaser.env]\nA = "1"\n\n[mcp_servers.dbaser.tools.run_query]\napproval_mode = "approve"\n';
    const server = own(withDbaser(text, SERVER));
    assert.deepEqual(Object.keys(server).sort(), ['disabled_tools', 'http_headers', 'tool_timeout_sec', 'tools', 'url']);
    assert.equal(server.tool_timeout_sec, 60);
    assert.equal((server.tools as Record<string, Record<string, unknown>>).run_query!.approval_mode, 'approve');
  });

  it('mantém as quebras de linha do Windows', () => {
    const out = withDbaser(MINE.replace(/\n/g, '\r\n'), SERVER);
    assert.equal(out, `${MINE}\n${BLOCK}`.replace(/\n/g, '\r\n'));
    assert.equal(withDbaser(out, SERVER), out);
  });

  it('recusa um arquivo com erro, dizendo a linha e sem mostrar o conteúdo', () => {
    assert.throws(() => withDbaser('a = 1\nsenha = "segredo\nb = 2\n', SERVER), (e: Error) => /line [23]/.test(e.message) && !/segredo/.test(e.message));
  });

  it('recusa os jeitos de escrever que não dá para trocar só no trecho', () => {
    for (const text of ['mcp_servers = { dbaser = { url = "http://x" } }\n', 'mcp_servers = { outro = { url = "http://x" } }\n', 'mcp_servers.dbaser.url = "http://x"\n', '[mcp_servers]\ndbaser = { url = "http://x" }\n'])
      assert.throws(() => withDbaser(text, SERVER), Error, text);
  });
});

describe('gravar o config.toml', () => {
  const home = mkdtempSync(join(tmpdir(), 'dbaser-codex-'));
  const file = join(home, 'config.toml');
  after(() => rmSync(home, { recursive: true, force: true }));

  it('cria o arquivo, e depois muda só o trecho; nada sobra na pasta', async () => {
    assert.equal(await connectCodex(home, SERVER), file);
    assert.equal(readFileSync(file, 'utf8'), BLOCK);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, MINE);
    await connectCodex(home, SERVER);
    assert.equal(readFileSync(file, 'utf8'), `${MINE}\n${BLOCK}`);
    assert.deepEqual(readdirSync(home), ['config.toml']);
  });

  it('um arquivo que outros usuários podiam ler passa a ser só da pessoa, porque agora tem o token', async (ctx) => {
    if (process.platform === 'win32') return ctx.skip('o Windows não usa essas permissões');
    writeFileSync(file, MINE);
    chmodSync(file, 0o644);
    await connectCodex(home, SERVER);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it('com erro no arquivo, ele fica como estava', async () => {
    writeFileSync(file, 'a = = 1\n');
    await assert.rejects(connectCodex(home, SERVER));
    assert.equal(readFileSync(file, 'utf8'), 'a = = 1\n');
    assert.deepEqual(readdirSync(home), ['config.toml']);
  });

  it('arquivo que é um link: muda o de verdade e o link continua', async (ctx) => {
    const real = join(home, 'dotfiles.toml');
    writeFileSync(real, 'a = 1\n');
    rmSync(file, { force: true });
    try {
      symlinkSync(real, file);
    } catch {
      return ctx.skip('sem permissão para criar links neste Windows');
    }
    await connectCodex(home, SERVER);
    assert.ok(lstatSync(file).isSymbolicLink());
    assert.match(readFileSync(real, 'utf8'), /^a = 1\n\n\[mcp_servers\.dbaser\]/);
  });

  it('a pasta é a do CODEX_HOME, quando ele existe', () => {
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try { assert.equal(codexHome(), home); } finally { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; }
    assert.ok(existsSync(home));
  });
});
