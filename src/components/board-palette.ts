import type { CopperLayerInfo } from '../lib/types';

/** Colours of the board canvas per theme; the renderers and the canvas hover card read them from here. */
export const BOARD_PALETTES = {
  dark: {
    background: '#0d131b', grid: '#263644', board: '#142a28', boardLine: '#659487',
    body: '#475b56', bodyLine: '#a2b5a6', chip: '#354b5d', chipLine: '#96b3c7',
    connector: '#5e5a49', connectorLine: '#bcb69a', chipInset: '#6e8799',
    pad: '#d6ddc8', label: '#e4eadf', labelBacking: '#0e191ed9', labelHalo: '#0e191e',
    hoverLine: '#e4ead7', hoverGlow: '#dde7cb4d', amberGlow: '#efb75170', netFill: '#285157',
    amber: '#efb751', amberFill: '#66502e', cyan: '#56d4cf', text: '#e8eff5', card: '#141d28', muted: '#8fa3b3',
    copperTop: '#c0804f', copperBottom: '#5d8fb0', silkTop: '#dedac8', silkBottom: '#b6c6d2',
    copperInner1: '#d6a84a', copperInner2: '#a978c9', copperInner3: '#6bbf7a',
    copperInner4: '#d86f5c', copperInner5: '#56c0bd', copperInner6: '#b7b55e',
  },
  light: {
    background: '#edf1ed', grid: '#cad4cc', board: '#e0e9df', boardLine: '#6d8879',
    body: '#a8b9ac', bodyLine: '#536f60', chip: '#a5b7c2', chipLine: '#4d6a80',
    connector: '#c8bda0', connectorLine: '#837653', chipInset: '#70899b',
    pad: '#365b4a', label: '#263f39', labelBacking: '#f6f9f0ed', labelHalo: '#f6f9f0',
    hoverLine: '#304f47', hoverGlow: '#365b4a45', amberGlow: '#a9752460', netFill: '#badfd9',
    amber: '#9b650d', amberFill: '#f3d79a', cyan: '#008a89', text: '#1b2b32', card: '#fcfcf8', muted: '#586b73',
    copperTop: '#b35f2a', copperBottom: '#2f6b93', silkTop: '#4b4f45', silkBottom: '#4f6575',
    copperInner1: '#9a6a12', copperInner2: '#7d4b9c', copperInner3: '#2f7d43',
    copperInner4: '#b3472f', copperInner5: '#1f7f8f', copperInner6: '#77721c',
  },
} as const;

export type BoardTheme = keyof typeof BOARD_PALETTES;
export type BoardPalette = { readonly [K in keyof typeof BOARD_PALETTES.dark]: string };

const INNER_COLOUR_KEYS = ['copperInner1', 'copperInner2', 'copperInner3', 'copperInner4', 'copperInner5', 'copperInner6'] as const;

/** The colour of one copper layer: top and bottom keep their own colours, inner layers cycle through the inner palette. */
export function copperLayerColor(theme: BoardTheme, layer: CopperLayerInfo, layers: readonly CopperLayerInfo[]): string {
  const palette = BOARD_PALETTES[theme];
  if (layer.side === 'top') return palette.copperTop;
  if (layer.side === 'bottom') return palette.copperBottom;
  const inner = layers.filter(item => item.side === 'inner').sort((a, b) => a.order - b.order);
  const index = Math.max(0, inner.findIndex(item => item.id === layer.id));
  return palette[INNER_COLOUR_KEYS[index % INNER_COLOUR_KEYS.length]];
}
