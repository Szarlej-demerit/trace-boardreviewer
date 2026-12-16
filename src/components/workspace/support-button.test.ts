import { existsSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LANGUAGES, catalogs, createTranslator } from '../../lib/i18n';
import type { Language } from '../../lib/i18n';
import { TopBar } from './TopBar';
import type { TopBarProps } from './TopBar';

const noop = (): void => undefined;
const topBar = (lang: Language, over: Partial<TopBarProps> = {}): string => renderToStaticMarkup(createElement(TopBar, {
  t: createTranslator(lang), hasBoard: false, boardName: '', format: '', fileName: '', filePath: '', componentCount: 0, layoutName: '', activeTab: 'board', splitEnabled: false,
  documentCount: 0, schematicCount: 0, focusLayout: false, leftOpen: false, rightOpen: false, maximized: false, desktop: undefined,
  onTab: noop, onSplit: noop, onOpen: noop, onHome: noop, onToggleFocus: noop, onSettings: noop, onPanels: noop, ...over,
}));
const readSource = (relative: string): string => readFileSync(new URL(`../../../${relative}`, import.meta.url), 'utf8');

describe('the top bar has no Support TRACE button', () => {
  it.each(LANGUAGES)('%s: no support button or support style hook is rendered', (lang) => {
    const html = topBar(lang);
    expect(html).not.toContain('data-testid="support-button"');
    expect(html).not.toContain('support-heart');
    expect(html).not.toContain((catalogs[lang] as Record<string, string>)['support.button']);
  });

  it('keeps the Open, language and settings buttons in order', () => {
    const html = topBar('en');
    const order = [...html.matchAll(/data-testid="([a-z-]+)"/g)].map((match) => match[1]);
    expect(order).toEqual(['open-board', 'language-button', 'settings-button']);
    for (const id of ['open-board', 'language-button', 'settings-button']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).not.toContain('data-testid="report-bug-button"');
  });

  it('does not load or ship the removed support button stylesheet', () => {
    expect(readSource('src/components/workspace/TopBar.tsx')).not.toContain('support-button.css');
    expect(existsSync(new URL('./support-button.css', import.meta.url))).toBe(false);
  });
});
