// Pedaços das legendas de cor (mapa de regiões e tabela dinâmica): o quadradinho de uma cor e a barra de uma escala contínua.

export const swatch = (el, color) => {
  const s = el('span', { class: 'lk sq' });
  s.style.background = color;
  return s;
};

/** A barra de uma escala (`colorScale` de media/maplogic.js), com um texto em cada ponta e o zero marcado, se ela passa por ele. */
export function ramp(el, scale, low, high) {
  const bar = el('span', { class: 'ramp' });
  bar.style.background = `linear-gradient(90deg, ${scale.stops.map(([p, c]) => `${c} ${(p * 100).toFixed(1)}%`).join(', ')})`;
  if (scale.middle !== null) {
    const zero = el('span', { class: 'zero', text: '0' });
    zero.style.left = scale.middle * 100 + '%';
    bar.append(zero);
  }
  return [el('span', { text: low }), bar, el('span', { text: high })];
}
