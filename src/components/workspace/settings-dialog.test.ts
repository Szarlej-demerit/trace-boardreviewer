import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogs, createFormatters, createTranslator, renderMessage } from '../../lib/i18n';
import type { AppSettings } from '../../lib/types';
import { SETTINGS_LANGUAGES, SettingsDialog } from './Dialogs';
import { UiContext, type UiContextValue } from './ui-context';

const ui: UiContextValue = { t: createTranslator('en'), fmt: createFormatters('en'), language: 'en', text: message => renderMessage('en', message), copy: () => {} };
const settings: AppSettings = { language: 'en', theme: 'dark', layout: 'workshop', motion: true, showLabels: true, showConnections: true, updateCheck: false, updateCheckAsked: false };
const dialog = (): string => renderToStaticMarkup(createElement(UiContext.Provider, { value: ui }, createElement(SettingsDialog, { settings, onUpdate: () => {}, onClose: () => {} })));

describe('the Settings dialog after removing the support UI', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const stubPage = (): void => {
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('window', {});
  };

  it('keeps the language menu and offers English only', () => {
    stubPage();
    const html = dialog();
    expect(SETTINGS_LANGUAGES).toEqual(['en']);
    expect(html).toContain('id="language-select"');
    expect(html).toContain('data-testid="language-select"');
    const options = [...html.matchAll(/<option value="([^"]+)"[^>]*>([^<]*)<\/option>/g)].map(match => [match[1], match[2]]);
    expect(options).toEqual([['en', 'English']]);
  });

  it('has no Support reminder switch and keeps the three remaining switches', () => {
    stubPage();
    const html = dialog();
    expect(html).not.toContain('support-notice-switch');
    expect(html).not.toContain((catalogs.en as Record<string, string>)['settings.supportNotice']);
    expect([...html.matchAll(/role="switch"/g)]).toHaveLength(3);
  });
});
