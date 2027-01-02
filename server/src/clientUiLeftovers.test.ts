import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { classifyCardLink } from '../../shared/cardLinks.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

describe('issue #69 client UI leftovers', () => {
  it('enables map popup close buttons, Escape dismiss, muted basemap, and numbered pins', () => {
    const mapView = readRepoFile('client/src/components/MapView.tsx');
    expect(mapView).toContain('closeButton: true');
    expect(mapView).toContain("event.key !== 'Escape'");
    expect(mapView).toContain('World_Light_Gray_Base');
    expect(mapView).toContain('Esri');
    expect(mapView).toContain('createPinIcon(r.evidence.tier, isSelected, index + 1)');
    expect(mapView).not.toContain('tile.openstreetmap.org');
  });

  it('labels House of Pho menu images as Menu rather than Website', () => {
    expect(classifyCardLink('http://houseofphomenu.com/menu3.jpg')).toMatchObject({
      label: 'Menu',
      kind: 'menu',
    });
  });

  it('uses tab semantics, a single clear-button focus treatment, and spaced result summary text', () => {
    const app = readRepoFile('client/src/App.tsx');
    const css = readRepoFile('client/src/index.css');
    const filterBar = readRepoFile('client/src/components/FilterBar.tsx');
    expect(app).toContain('role="tablist"');
    expect(app).toContain('role="tab"');
    expect(css).toMatch(/\.field-clear-btn:focus-visible\s*\{[\s\S]*?outline:\s*2px solid/);
    expect(css).toMatch(/\.zine-field:has\(\.field-clear-btn:focus-visible\)/);
    expect(filterBar).toContain("{summaryText}{' '}");
  });

  it('caps dish input length, reports empty searches, and updates loading/expand copy', () => {
    const searchBar = readRepoFile('client/src/components/SearchBar.tsx');
    const filterBar = readRepoFile('client/src/components/FilterBar.tsx');
    const card = readRepoFile('client/src/components/RestaurantCard.tsx');
    expect(searchBar).toContain('maxLength={120}');
    expect(searchBar).toContain('Enter a dish, cuisine, or craving to search.');
    expect(searchBar).toContain('Checked real menus and diner mentions');
    expect(filterBar).toContain("'Searching…'");
    expect(card).toContain('Hide matching dish');
  });
});
