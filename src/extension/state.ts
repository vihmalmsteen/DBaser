import { isDeepStrictEqual } from 'node:util';
import type * as vscode from 'vscode';

/** Quanto esperar o eco de uma gravação anterior antes de conferir, e quantas vezes gravar de novo. */
const SETTLE_MS = 60;
const ATTEMPTS = 6;

/**
 * Grava no globalState e confere que ficou. O VS Code guarda todas as chaves da extensão num bloco só e devolve cada gravação ao host: o
 * eco de uma anterior (o histórico grava a cada consulta) que chega no meio desta a desfaz, e o que se perde assim não volta. Para o
 * que não pode sumir; o histórico tem a sua própria proteção (a lista fica em memória).
 */
export async function setState(state: vscode.Memento, key: string, value: unknown): Promise<void> {
  for (let i = 0; i < ATTEMPTS; i++) {
    await state.update(key, value);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    if (isDeepStrictEqual(state.get(key), value)) return;
  }
}
