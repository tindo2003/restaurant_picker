import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  currentRelativeUrl,
  isOriginalHomeUrl,
  ORIGINAL_HOME_PATH,
  resolveHomeRefreshAction,
} from '../../client/src/utils/homeRefresh.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const primaryClick = {
  defaultPrevented: false,
  button: 0,
  metaKey: false,
  altKey: false,
  ctrlKey: false,
  shiftKey: false,
};

describe('OnTheMenu home refresh', () => {
  it('treats the site root without query or hash as the original URL', () => {
    expect(ORIGINAL_HOME_PATH).toBe('/');
    expect(isOriginalHomeUrl('/')).toBe(true);
    expect(isOriginalHomeUrl('')).toBe(true);
    expect(isOriginalHomeUrl('/?q=pho&preset=san-jose')).toBe(false);
    expect(
      currentRelativeUrl({
        pathname: '/',
        search: '?q=s%C3%BAp+cua&preset=san-jose&r=5',
        hash: '',
      }),
    ).toBe('/?q=s%C3%BAp+cua&preset=san-jose&r=5');
  });

  it('reloads on the original URL and assigns / after a search URL change', () => {
    expect(resolveHomeRefreshAction(primaryClick, '/')).toBe('reload');
    expect(
      resolveHomeRefreshAction(primaryClick, '/?q=pho&preset=san-jose&r=5'),
    ).toBe('assign');
    expect(
      resolveHomeRefreshAction(
        { ...primaryClick, metaKey: true },
        '/?q=pho',
      ),
    ).toBe('ignore');
  });

  it('renders the upper-left brand as an OnTheMenu home link', () => {
    const searchBar = readFileSync(
      resolve(REPO_ROOT, 'client/src/components/SearchBar.tsx'),
      'utf8',
    );
    const indexHtml = readFileSync(
      resolve(REPO_ROOT, 'client/index.html'),
      'utf8',
    );

    expect(searchBar).toContain('OnTheMenu');
    expect(searchBar).not.toContain('DishMap');
    expect(searchBar).toMatch(
      /<a\b[^>]*className="zine-mark"[^>]*href=\{ORIGINAL_HOME_PATH\}/,
    );
    expect(searchBar).toContain('aria-label="OnTheMenu home"');
    expect(searchBar).toContain('onClick={refreshToOriginalUrl}');
    expect(indexHtml).toContain(
      '<title>OnTheMenu Bay Area — Find Restaurants by Exact Dish</title>',
    );
  });
});
