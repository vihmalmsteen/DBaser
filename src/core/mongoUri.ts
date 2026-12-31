// ---------------------------------------------------------------------------------------------------------------------
// String de conexão do MongoDB + túnel SSH: o host/porta ficam dentro da string, então para passar pelo túnel é preciso
// achar o destino e trocar o endereço pela porta local. Só aceita um servidor (mongodb://host:porta).
// ---------------------------------------------------------------------------------------------------------------------

import { t } from './i18n';

interface Parts {
  scheme: string;
  userinfo: string;
  hosts: string;
  rest: string;
}

function split(uri: string): Parts {
  const m = /^(mongodb(?:\+srv)?:\/\/)([^/?]*)(.*)$/is.exec(uri.trim());
  if (!m) throw new Error(t('The connection string must start with mongodb://'));
  const authority = m[2]!;
  const at = authority.lastIndexOf('@');
  return { scheme: m[1]!, userinfo: at >= 0 ? authority.slice(0, at + 1) : '', hosts: at >= 0 ? authority.slice(at + 1) : authority, rest: m[3]! };
}

/** O servidor a que o túnel deve chegar. Recusa `mongodb+srv://` e listas de servidores (não dá para decidir por qual passar). */
export function tunnelTarget(uri: string): { host: string; port: number } {
  const { scheme, hosts } = split(uri);
  if (/\+srv/i.test(scheme)) throw new Error(t('mongodb+srv:// does not work with an SSH tunnel (the address turns into several servers through DNS). Use mongodb://server:port.'));
  if (hosts.includes(',')) throw new Error(t('An SSH tunnel with several servers in the connection string is not supported: give just one (mongodb://server:port).'));
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hosts);
  if (!m) throw new Error(t('Could not find the server in the connection string.'));
  const host = m[1]!.replace(/^\[|\]$/g, '');
  return { host: decodeURIComponent(host), port: m[2] ? Number(m[2]) : 27017 };
}

/** A mesma string, apontando para o túnel; `directConnection=true` (sem ele o driver tentaria os nomes que o servidor anuncia). */
export function rewriteUri(uri: string, tunnel: { host: string; port: number }): string {
  const p = split(uri);
  let rest = p.rest;
  if (!/[?&]directConnection=/i.test(rest)) rest += (rest.includes('?') ? '&' : rest.startsWith('/') ? '?' : '/?') + 'directConnection=true';
  return `${p.scheme}${p.userinfo}${tunnel.host}:${tunnel.port}${rest}`;
}
