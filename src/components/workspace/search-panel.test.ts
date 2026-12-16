import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkspaceApi } from '../../app/api';
import { LANGUAGES, catalogs, createFormatters, createTranslator, renderMessage } from '../../lib/i18n';
import type { Language } from '../../lib/i18n';
import type { Board } from '../../lib/types';
import { SearchPanel } from './SearchPanel';
import { UiContext } from './ui-context';
import type { UiContextValue } from './ui-context';

const decode = (html: string): string => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const catalog = (lang: Language, key: string): string => (catalogs[lang] as Record<string, string>)[key];
const uiFor = (lang: Language): UiContextValue => ({ t: createTranslator(lang), fmt: createFormatters(lang), language: lang, text: message => renderMessage(lang, message), copy: () => {} });
const withUi = (lang: Language, element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(UiContext.Provider, { value: uiFor(lang) }, element));

const EMPTY_BOARD: Board = { name: 'synthetic', format: 'test', units: 'mm', components: [], pins: [], nets: [], outline: [], bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, warnings: [] };
/** A query that has no result rows: either the search is still pending, or it found nothing. */
const apiWithSearch = (pending: boolean) => ({
  state: { board: EMPTY_BOARD, notes: [], probe: {}, search: { query: 'no such part', result: null, pending } },
  actions: { setSearchQuery: () => {}, activateSearchRow: () => {} },
}) as unknown as WorkspaceApi;
const render = (lang: Language, pending: boolean) => withUi(lang, createElement(SearchPanel, {
  api: apiWithSearch(pending), side: 'top', allSides: false, onAllSides: () => {}, onRecents: () => {}, inputRef: { current: null }, onActivated: () => {},
}));
/** The paragraph of the empty state (inside data-testid="search-empty"). */
const emptyText = (html: string): string => decode(/data-testid="search-empty"[\s\S]*?<p>([^<]*)<\/p>/.exec(html)![1]);

describe('the layer panel in the left sidebar', () => {
  it('lists components, every copper layer and every silkscreen layer with their toggles', () => {
    const board: Board = {
      ...EMPTY_BOARD,
      copper: {
        pads: [], lines: [], arcs: [], polygons: [], holes: [],
        layers: [{ id: 'signal_1', name: 'signal_1', side: 'top', order: 0 }, { id: 'gnd2', name: 'gnd2', side: 'inner', order: 1 }, { id: 'signal_2', name: 'signal_2', side: 'bottom', order: 2 }],
      },
      silk: { lines: [], arcs: [], polygons: [], layers: [{ id: 'sst', name: 'sst', side: 'top', order: 0 }] },
    };
    const api = { state: { board, notes: [], probe: {}, search: { query: '', result: null, pending: false } }, actions: { setSearchQuery: () => {}, activateSearchRow: () => {} } } as unknown as WorkspaceApi;
    const html = withUi('en', createElement(SearchPanel, {
      api, side: 'top', allSides: false, onAllSides: () => {}, onRecents: () => {}, inputRef: { current: null }, onActivated: () => {},
      layerVisibility: { components: { top: true, bottom: false }, copper: { gnd2: false }, silkscreen: { sst: false } }, onToggleLayer: () => {},
    }));
    expect(html).toContain('data-testid="layer-panel"');
    expect(html).toContain('data-testid="layers-resizer"');
    expect(html).toContain('role="separator"');
    expect(html.indexOf('data-testid="layer-panel"')).toBeLessThan(html.indexOf('data-testid="search-input"'));
    expect(html).toContain('data-testid="layer-components-top"');
    expect(html).toContain('data-testid="layer-components-bottom"');
    expect(html).toContain('data-testid="layer-copper-signal_1"');
    expect(html).toContain('data-testid="layer-copper-gnd2"');
    expect(html).toContain('data-testid="layer-copper-signal_2"');
    expect(html).toContain('data-testid="layer-silk-sst"');
    expect(decode(html)).toContain('Components (Top)');
    expect(decode(html)).toContain('Components (Bottom)');
    expect(decode(html)).toContain('signal_1');
    expect(decode(html)).toContain('gnd2');
    expect(decode(html)).toContain('signal_2');
    expect(decode(html)).toMatch(/sst \(top\)/i);
    expect(/data-testid="layer-components-top"[^>]*checked/.test(html)).toBe(true);
    expect(/data-testid="layer-components-bottom"[^>]*checked/.test(html)).toBe(false);
    expect(/data-testid="layer-copper-signal_1"[^>]*checked/.test(html)).toBe(true);
    expect(/data-testid="layer-copper-gnd2"[^>]*checked/.test(html)).toBe(false);
    expect(/data-testid="layer-silk-sst"[^>]*checked/.test(html)).toBe(false);
    // Checkboxes and layer names are separate controls: only the checkbox toggles visibility, the name button highlights.
    expect(html).not.toContain('<label class="layer-row"');
    expect(html).toContain('data-testid="layer-name-copper-signal_1"');
    expect(html).toContain('aria-pressed="false"');
    const highlighted = withUi('en', createElement(SearchPanel, {
      api, side: 'top', allSides: false, onAllSides: () => {}, onRecents: () => {}, inputRef: { current: null }, onActivated: () => {},
      layerVisibility: { components: { top: true, bottom: true }, copper: {}, silkscreen: {} }, onToggleLayer: () => {}, onHighlightLayer: () => {},
      highlightedLayer: { kind: 'copper', id: 'signal_1' },
    }));
    expect(highlighted).toMatch(/class="layer-name active"[^>]*aria-pressed="true"[^>]*data-testid="layer-name-copper-signal_1"/);
    expect(highlighted).toMatch(/class="layer-name"[^>]*aria-pressed="false"[^>]*data-testid="layer-name-copper-gnd2"/);
  });
});

describe('the empty state of the parts search is in the catalog language', () => {
  it.each(LANGUAGES)('%s: a query without a match says so', lang => {
    expect(emptyText(render(lang, false))).toBe(catalog(lang, 'search.noMatch'));
  });
  it.each(LANGUAGES)('%s: while the search is pending it says so, and the loader is labelled the same way', lang => {
    const html = render(lang, true);
    expect(emptyText(html)).toBe(catalog(lang, 'search.searching'));
    expect(decode(html)).toContain(`aria-label="${catalog(lang, 'search.searching')}"`);
  });
  it('keeps the English texts unchanged', () => {
    expect(emptyText(render('en', false))).toBe('Nothing matches this search.');
    expect(emptyText(render('en', true))).toBe('Searching…');
  });
});
