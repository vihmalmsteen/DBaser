import * as vscode from 'vscode';
import { t } from '../core/i18n';
import { MapTiles, OSM_TILES, parseTile } from '../core/mapTiles';

/** O que a saída do notebook precisa saber do fundo de ruas dos mapas. */
export interface MapPrefs extends Record<string, unknown> {
  streets: boolean;
  /** O crédito que aparece no mapa (as regras do servidor pedem) e o endereço dele. */
  attribution: string;
  link: string;
  /** As cores podem ser invertidas no tema escuro: só no servidor padrão, que se sabe que é claro. */
  invert: boolean;
}

/** As configurações do fundo de ruas: se uma delas muda, os mapas abertos se atualizam. */
export const MAP_PREF_KEYS = ['dbaser.map.streets', 'dbaser.map.tileServer', 'dbaser.map.tileAttribution'];

const config = () => vscode.workspace.getConfiguration('dbaser');
const serverOf = () => config().get<string>('map.tileServer', OSM_TILES).trim() || OSM_TILES;

export function mapPrefs(): MapPrefs {
  const own = serverOf() === OSM_TILES;
  return { streets: config().get<boolean>('map.streets', false), attribution: config().get<string>('map.tileAttribution', '').trim(), link: own ? 'https://www.openstreetmap.org/copyright' : '', invert: own };
}

const hostOf = (template: string) => { try { return new URL(template.replace('{s}.', '')).host; } catch { return template; } };

/**
 * O fundo de ruas dos mapas. Nada é pedido à internet enquanto `dbaser.map.streets` estiver desligado: um notebook de outra pessoa pode pedir o
 * fundo, mas quem libera é quem está usando (a configuração é do usuário, não da pasta).
 */
export class MapStreets {
  private readonly tiles: MapTiles;

  constructor(context: vscode.ExtensionContext) {
    const version = String((context.extension.packageJSON as { version?: string }).version ?? '');
    this.tiles = new MapTiles({ dir: vscode.Uri.joinPath(context.globalStorageUri, 'map-tiles').fsPath, userAgent: `DBaser/${version} (VS Code extension)` });
  }

  /** Só os testes de integração usam: responde no lugar da pergunta. */
  onAsk?: () => boolean;

  /** Pergunta se pode ligar o fundo de ruas, dizendo o que sai do computador. Devolve se ficou ligado. */
  async ask(): Promise<boolean> {
    if (mapPrefs().streets) return true;
    const yes = t('Turn On');
    const accepted = this.onAsk
      ? this.onAsk()
      : (await vscode.window.showInformationMessage(
          t('Show streets behind the maps?'),
          { modal: true, detail: t('DBaser will ask {0} for images of the area you look at. That server sees the area and your network address, and never your data, points or queries. It is the only part of the maps that uses the internet, and you can turn it off in the settings (dbaser.map.streets).', hostOf(serverOf())) },
          yes,
        )) === yes;
    if (accepted) await config().update('map.streets', true, vscode.ConfigurationTarget.Global);
    return accepted;
  }

  /** A resposta ao pedido de uma imagem: `{ url }` ou `{ error }`. */
  async tile(m: Record<string, unknown>): Promise<{ url: string } | { error: string }> {
    const at = parseTile(m);
    if (!at || !mapPrefs().streets) return { error: t('The street background is turned off in the settings.') };
    try {
      return { url: await this.tiles.get(serverOf(), at) };
    } catch (e) {
      return { error: `${hostOf(serverOf())}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}
