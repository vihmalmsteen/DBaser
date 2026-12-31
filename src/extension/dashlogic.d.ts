/** A disposição dos cartões de um painel (media/dashlogic.js), a mesma na página e aqui. */
declare module '*/dashlogic.js' {
  export interface Size {
    w: number;
    h: number;
  }
  export interface Spot extends Size {
    x: number;
    y: number;
  }
  export function sizeFor(show: string, type?: string): Size;
  export function spotFor(cards: readonly Spot[], size: Size): Spot;
  /** Sobe cada cartão até encostar no de cima. */
  export function compact<T extends Spot & { id: string }>(cards: readonly T[]): T[];
  /** Dois valores de um filtro são o mesmo. */
  export function same(a: unknown, b: unknown): boolean;
}
