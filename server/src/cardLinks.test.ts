import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyCardLink,
  isGoogleMapsUrl,
  parseHttpUrl,
  resolveCardMapsLink,
  resolveCardSourceLink,
  sanitizeSourceUrl,
  urlsReferToSameDestination,
} from '../../shared/cardLinks.js';
import type {
  DishExpansion,
  MatchedMenuDish,
  VerifiedRestaurant,
} from '../../shared/types.js';
import { DishCacheDb } from './db/cache.js';
import type { LocalMatchedRestaurant } from './services/localMenuIndex.js';
import { getMockRestaurantsForQuery } from './services/mockData.js';
import type { CandidatePlace } from './services/places.js';
import { hydrateLocalRestaurants } from './services/placesHydrator.js';
import { verifyCandidateWave } from './services/verifier.js';

function makeRestaurant(
  overrides: Partial<VerifiedRestaurant> = {},
): VerifiedRestaurant {
  return {
    placeId: 'place-1',
    name: 'Test Noodle House',
    address: '100 Main St, San Jose, CA 95112',
    city: 'San Jose',
    lat: 37.3382,
    lng: -121.8863,
    distanceMiles: 1.2,
    rating: 4.5,
    ratingCount: 320,
    priceLevel: '$$',
    isOpenNow: true,
    todayHours: '10:00 AM – 9:00 PM',
    websiteUri: 'https://testnoodle.example.com/',
    googleMapsUri: 'https://www.google.com/maps/search/?api=1&query=Test+Noodle+House',
    cuisineLabel: 'Vietnamese Restaurant',
    evidence: {
      tier: 'confirmed_menu',
      matchedItemName: 'Súp Cua',
      price: '$12.95',
      snippet: 'Crab meat and asparagus soup.',
      sourceUrl: 'https://testnoodle.example.com/menu',
      sourceLabel: 'Menu',
      sourceType: 'official_menu',
      modifierMatch: false,
      verifiedAt: Date.now(),
      fromCache: false,
    },
    ...overrides,
  };
}

function makeDish(overrides: Partial<MatchedMenuDish> = {}): MatchedMenuDish {
  return {
    dishId: 1,
    name: 'Súp Cua',
    canonicalName: 'sup cua',
    nativeName: null,
    price: '$12.95',
    description: 'Crab and asparagus soup',
    sourceUrl: 'https://testnoodle.example.com/menu',
    clusterKey: 'sup_cua',
    ...overrides,
  };
}

describe('parseHttpUrl', () => {
  it('accepts trimmed valid http and https URLs', () => {
    expect(parseHttpUrl('https://example.com/menu')?.href).toBe(
      'https://example.com/menu',
    );
    expect(parseHttpUrl('  http://pho-spot.co.uk/dinner?page=2#soups  ')?.href).toBe(
      'http://pho-spot.co.uk/dinner?page=2#soups',
    );
    expect(parseHttpUrl('HTTPS://EXAMPLE.COM/Menu')?.href).toBe(
      'https://example.com/Menu',
    );
  });

  it('rejects non-HTTP(S) schemes, relative paths, control chars, credentials, and malformed hosts', () => {
    const invalid = [
      null,
      undefined,
      '',
      '   ',
      'chain-clone://restaurant/42',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'mailto:hello@example.com',
      'tel:+14085551234',
      'ftp://example.com/menu.pdf',
      'file:///etc/passwd',
      'blob:https://example.com/abc',
      '/menu',
      'menu.html',
      '//example.com/menu',
      'not a url at all',
      'https://',
      'https://.',
      'https://..',
      'https://invalid',
      'http://localhost:3000/menu',
      'https://foo..bar.com/menu',
      'https://user:pass@example.com/menu',
      'https://example.com/menu\nbar',
      'https://example.com/\u0000menu',
      'http://127.0.0.1/menu',
      'http://0.0.0.0/menu',
      'http://10.0.0.1/menu',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.1/menu',
      'http://172.16.0.1/menu',
      'http://172.31.255.255/menu',
      'http://[::1]/menu',
      'http://foo.localhost/menu',
      'http://localhost.localdomain/menu',
      'http://printer.local/menu',
    ];
    for (const raw of invalid) {
      expect(parseHttpUrl(raw), `expected null for ${String(raw)}`).toBeNull();
    }
  });
});

describe('isGoogleMapsUrl & urlsReferToSameDestination', () => {
  it('detects all standard Google Maps URL variants', () => {
    const mapsUrls = [
      'https://maps.google.com/',
      'https://maps.google.com/?cid=123456789',
      'https://maps.google.com/?q=place_id:ChIJabc123',
      'https://maps.google.co.uk/maps?q=pho',
      'https://maps.google.com.vn/?q=sup+cua',
      'https://google.com/maps',
      'https://www.google.com/maps/search/?api=1&query=Pho+Ha+Noi',
      'https://www.google.com/maps/place/Pho+Ha+Noi/@37.33,-121.85',
      'https://m.google.com/maps/place/Test',
      'https://www.google.ca/maps/place/Test',
      'https://maps.app.goo.gl/abcDEF123',
      'https://goo.gl/maps/abcDEF123',
      'https://www.goo.gl/maps/abcDEF123',
      'https://g.page/pho-ha-noi',
      'https://g.page/r/CSomething/review',
      'https://www.google.com/local/place/fid/0x808fccb/photosphere',
      'https://www.google.com/local/place/pho/menu',
      'https://www.google.com/local/places/123',
      'https://local.google.com/place?id=123',
      'https://maps.google.cat/?q=pho',
      'https://www.google.cat/maps/place/Pho',
    ];
    for (const url of mapsUrls) {
      expect(isGoogleMapsUrl(url), `expected true for ${url}`).toBe(true);
      expect(classifyCardLink(url), `expected null classification for ${url}`).toBeNull();
    }
  });

  it('does not false-positive on lookalike domains or non-Maps Google services', () => {
    const nonMapsUrls = [
      'https://evilgoogle.com/maps',
      'https://google.com.evil.com/maps',
      'https://maps.google.com.evil.com/',
      'https://evilg.page/pho',
      'https://maps.app.goo.gl.evil.com/abc',
      'https://sites.google.com/view/myrestaurant/menu',
      'https://drive.google.com/file/d/12345/view',
      'https://www.google.com/search?q=sup+cua',
      'https://goo.gl/forms/abc123',
      'https://example.com/maps',
    ];
    for (const url of nonMapsUrls) {
      expect(isGoogleMapsUrl(url), `expected false for ${url}`).toBe(false);
    }
  });

  it('deduplicates equivalent destinations regardless of scheme, www, trailing slash, query order, or hash', () => {
    expect(
      urlsReferToSameDestination(
        'https://www.example.com/place/?b=2&a=1#reviews',
        'http://example.com/place?a=1&b=2',
      ),
    ).toBe(true);
    expect(
      urlsReferToSameDestination(
        'https://example.com/menu',
        'https://example.com/about',
      ),
    ).toBe(false);
    expect(
      urlsReferToSameDestination(
        'https://example.com/menu?id=1',
        'https://example.com/menu?id=2',
      ),
    ).toBe(false);
    expect(
      urlsReferToSameDestination('chain-clone://restaurant/1', 'https://example.com'),
    ).toBe(false);
  });
});

describe('classifyCardLink', () => {
  it('classifies PDF menus accurately without mislabeling homepages or social links', () => {
    expect(
      classifyCardLink('https://example.com/files/Dinner-Menu.PDF?v=2#page=1'),
    ).toEqual({
      url: 'https://example.com/files/Dinner-Menu.PDF?v=2#page=1',
      label: 'Menu (PDF)',
      kind: 'menu',
    });
    expect(
      classifyCardLink('https://drive.google.com/file/d/12345/view', {
        sourceType: 'pdf_menu',
      }),
    ).toEqual({
      url: 'https://drive.google.com/file/d/12345/view',
      label: 'Menu (PDF)',
      kind: 'menu',
    });
    // Homepage or social URL with erroneous pdf_menu sourceType must NOT become Menu (PDF)
    expect(
      classifyCardLink('https://example.com/', { sourceType: 'pdf_menu' })?.label,
    ).toBe('Website');
    expect(
      classifyCardLink('https://www.instagram.com/phospot/', {
        sourceType: 'pdf_menu',
      })?.label,
    ).toBe('Instagram');
    // pdf_menu precedence & tightened extensionless heuristic
    expect(
      classifyCardLink('https://order.toasttab.com/online/pho-ha-noi', {
        sourceType: 'pdf_menu',
      }),
    ).toEqual({
      url: 'https://order.toasttab.com/online/pho-ha-noi',
      label: 'Online Menu',
      kind: 'ordering',
    });
    expect(
      classifyCardLink('https://pho.example.com/menu.html', {
        sourceType: 'pdf_menu',
      }),
    ).toEqual({
      url: 'https://pho.example.com/menu.html',
      label: 'Menu',
      kind: 'menu',
    });
    for (const nonPdfUrl of [
      'https://pho.example.com/assets/photo.jpg',
      'https://pho.example.com/en/',
      'https://pho.example.com/vi',
      'https://pho.example.com/locations/san-jose',
      'https://pho.example.com/about-our-menu',
      'https://pho.example.com/contact',
    ]) {
      expect(
        classifyCardLink(nonPdfUrl, { sourceType: 'pdf_menu' }),
        `expected Website for ${nonPdfUrl} with pdf_menu`,
      ).toMatchObject({ label: 'Website', kind: 'website' });
    }
    expect(
      classifyCardLink('https://pho.example.com/download/menu', {
        sourceType: 'pdf_menu',
      }),
    ).toMatchObject({ label: 'Menu (PDF)', kind: 'menu' });
    expect(
      classifyCardLink('https://pho.example.com/api/export?format=pdf', {
        sourceType: 'pdf_menu',
      }),
    ).toMatchObject({ label: 'Menu (PDF)', kind: 'menu' });
  });

  it('classifies known online ordering storefronts as Online Menu and corporate/root pages as Website', () => {
    const orderingUrls = [
      'https://order.toasttab.com/online/pho-ha-noi',
      'https://www.toasttab.com/local/order/pho-ha-noi',
      'https://pho-ha-noi.square.site/',
      'https://mypho.popmenu.com/',
      'https://squareup.com/store/pho-ha-noi',
      'https://www.doordash.com/store/pho-ha-noi-123/',
      'https://www.ubereats.com/store/pho-ha-noi/abc',
      'https://www.grubhub.com/restaurant/pho-ha-noi/123',
      'https://order.online/store/pho-ha-noi-123',
      'https://direct.chownow.com/order/12345/locations/67890',
      'https://www.menufy.com/order',
      'https://www.beyondmenu.com/12345/san-jose/pho.aspx',
      'https://www.popmenu.com/restaurants/pho',
      'https://www.clover.com/online-ordering/pho-ha-noi',
      'https://order.olo.com/pho',
      'https://order.spoton.com/pho',
      'https://www.fantuanorder.com/store/pho',
      'https://www.hungrypanda.co/store/pho',
      'https://www.singleplatform.com/menu/pho',
      'https://slicelife.com/restaurants/ca/san-jose/pizza/menu',
      'https://www.seamless.com/menu/pho',
      'https://www.trycaviar.com/store/pho',
      'https://postmates.com/store/pho',
      'https://www.allmenus.com/ca/san-jose/123-pho/menu/',
      'https://www.menupages.com/pho/menu',
      'https://www.sirved.com/restaurant/san-jose-california-usa/pho/123/menus',
    ];
    for (const url of orderingUrls) {
      const res = classifyCardLink(url);
      expect(res, `expected Online Menu for ${url}`).toMatchObject({
        label: 'Online Menu',
        kind: 'ordering',
      });
    }

    const corporateOrderingUrls = [
      'https://squareup.com',
      'https://www.squareup.com/',
      'https://squareup.com/us/en/point-of-sale',
      'https://squareup.com/gift-cards',
      'https://www.toasttab.com/',
      'https://pos.toasttab.com/',
      'https://www.toasttab.com/about',
      'https://www.doordash.com/',
      'https://www.doordash.com/about',
      'https://order.online/',
      'https://square.site/',
      'https://www.ubereats.com/',
      'https://www.grubhub.com/',
      'https://www.clover.com/',
      'https://www.popmenu.com/',
      'https://popmenu.com/',
    ];
    for (const url of corporateOrderingUrls) {
      const res = classifyCardLink(url);
      expect(res, `expected Website for corporate/root ordering URL ${url}`).toMatchObject({
        label: 'Website',
        kind: 'website',
      });
    }
  });

  it('classifies review and community platforms honestly', () => {
    expect(classifyCardLink('https://www.yelp.com/menu/pho-ha-noi-san-jose')).toMatchObject({
      label: 'Yelp Menu',
      kind: 'menu',
    });
    expect(classifyCardLink('https://www.yelp.com/biz/pho-ha-noi-san-jose/menu')).toMatchObject({
      label: 'Yelp Menu',
      kind: 'menu',
    });
    expect(classifyCardLink('https://www.yelp.com/biz/pho-ha-noi-san-jose')).toMatchObject({
      label: 'Yelp',
      kind: 'review',
    });
    expect(classifyCardLink('https://www.reddit.com/r/SanJose/comments/abc/sup_cua')).toMatchObject({
      label: 'Reddit',
      kind: 'review',
    });
    expect(classifyCardLink('https://redd.it/abc123')).toMatchObject({
      label: 'Reddit',
      kind: 'review',
    });
    expect(classifyCardLink('https://www.tripadvisor.com/Restaurant_Review-g33020')).toMatchObject({
      label: 'TripAdvisor',
      kind: 'review',
    });
    expect(classifyCardLink('https://foursquare.com/v/pho-ha-noi/123')).toMatchObject({
      label: 'Foursquare',
      kind: 'review',
    });
    expect(classifyCardLink('https://www.opentable.com/r/pho-ha-noi-san-jose')).toMatchObject({
      label: 'OpenTable',
      kind: 'review',
    });
    // Lookalike host boundary check
    expect(classifyCardLink('https://notyelp.com/biz/foo')).toMatchObject({
      label: 'Website',
      kind: 'website',
    });
    expect(classifyCardLink('https://phox.com/')).toMatchObject({
      label: 'Website',
      kind: 'website',
    });
  });

  it('classifies social platforms honestly', () => {
    expect(classifyCardLink('https://www.instagram.com/phohanoisj/')).toMatchObject({
      label: 'Instagram',
      kind: 'social',
    });
    expect(classifyCardLink('https://www.facebook.com/phohanoisj/menu')).toMatchObject({
      label: 'Facebook',
      kind: 'social',
    });
    expect(classifyCardLink('https://fb.com/phohanoisj')).toMatchObject({
      label: 'Facebook',
      kind: 'social',
    });
    expect(classifyCardLink('https://www.tiktok.com/@phohanoisj')).toMatchObject({
      label: 'TikTok',
      kind: 'social',
    });
    expect(classifyCardLink('https://x.com/phohanoisj')).toMatchObject({
      label: 'X',
      kind: 'social',
    });
    expect(classifyCardLink('https://twitter.com/phohanoisj')).toMatchObject({
      label: 'X',
      kind: 'social',
    });
    expect(classifyCardLink('https://www.youtube.com/watch?v=abc')).toMatchObject({
      label: 'YouTube',
      kind: 'social',
    });
    expect(classifyCardLink('https://youtu.be/abc')).toMatchObject({
      label: 'YouTube',
      kind: 'social',
    });
    expect(classifyCardLink('https://linktr.ee/phohanoisj')).toMatchObject({
      label: 'Links',
      kind: 'social',
    });
  });

  it('never labels homepages or explicit non-menu pages as Menu', () => {
    const websiteUrls = [
      'https://phospot.example.com/',
      'https://phospot.example.com/home',
      'https://phospot.example.com/about',
      'https://phospot.example.com/about-us',
      'https://phospot.example.com/contact',
      'https://phospot.example.com/contact-us',
      'https://phospot.example.com/locations',
      'https://phospot.example.com/locations/san-jose',
      'https://phospot.example.com/hours',
      'https://phospot.example.com/careers',
      'https://phospot.example.com/privacy',
      'https://phospot.example.com/terms',
      'https://phospot.example.com/gallery',
      'https://phospot.example.com/reservations',
      'https://phospot.example.com/gift-cards',
      'https://phospot.example.com/border-info',
      'https://phospot.example.com/menu/privacy',
      'https://menu.phospot.example.com/about',
      'https://phospot.example.com/our-chefs',
      'https://phospot.example.com/about-our-menu',
      'https://phospot.example.com/order-gift-cards',
      'https://phospot.example.com/gift-card-order',
      'https://phospot.example.com/about-our-food',
      'https://phospot.example.com/dinner-reservations',
      'https://phospot.example.com/food-blog',
      'https://phospot.example.com/food-blog/best-soup',
      'https://phospot.example.com/blog/our-new-menu',
      'https://phospot.example.com/blog/best-noodles-san-jose',
      'https://phospot.example.com/news/lunch-hours-update',
      'https://phospot.example.com/press/best-soups-award',
      'https://phospot.example.com/careers/delivery-driver',
      'https://phospot.example.com/about/food-safety',
      'https://phospot.example.com/events/private-dinner',
      'https://phospot.example.com/private-dining/dinner',
      'https://phospot.example.com/faq/order-policy',
      'https://phospot.example.com/images/food-hero.jpg',
      'https://phospot.example.com/assets/noodles-banner.png',
    ];
    for (const url of websiteUrls) {
      const res = classifyCardLink(url, { sourceType: 'official_menu' });
      expect(res, `expected Website for ${url}`).toMatchObject({
        label: 'Website',
        kind: 'website',
      });
    }
  });

  it('labels genuine menu URLs as Menu', () => {
    const menuUrls = [
      'https://menu.phospot.example.com/',
      'https://order.phospot.example.com/',
      'https://phospot.example.com/menu',
      'https://phospot.example.com/en/menu',
      'https://phospot.example.com/Dinner%20Menu',
      'https://phospot.example.com/menus/dinner',
      'https://phospot.example.com/locations/san-jose/menu',
      'https://phospot.example.com/food',
      'https://phospot.example.com/dishes',
      'https://phospot.example.com/lunch',
      'https://phospot.example.com/dinner',
      'https://phospot.example.com/brunch',
      'https://phospot.example.com/breakfast',
      'https://phospot.example.com/drinks',
      'https://phospot.example.com/takeout',
      'https://phospot.example.com/order',
      'https://phospot.example.com/order-online',
      'https://phospot.example.com/dim-sum',
      'https://phospot.example.com/noodles',
      'https://phospot.example.com/soups',
      'https://phospot.example.com/menu.html',
      'https://phospot.example.com/#menu',
      'https://phospot.example.com/home#dinner',
      'https://phospot.example.com/menu#appetizers',
    ];
    for (const url of menuUrls) {
      const res = classifyCardLink(url);
      expect(res, `expected Menu for ${url}`).toMatchObject({
        label: 'Menu',
        kind: 'menu',
      });
    }

    // Direct menu image URL only labeled Menu when OCR / menu_page sourceType is set
    expect(
      classifyCardLink('https://cdn.example.com/uploads/scan-1.jpg', {
        sourceType: 'ocr_menu',
      }),
    ).toMatchObject({ label: 'Menu', kind: 'menu' });
    expect(
      classifyCardLink('https://cdn.example.com/uploads/scan-1.png', {
        sourceType: 'photo_ocr',
      }),
    ).toMatchObject({ label: 'Menu', kind: 'menu' });
    expect(
      classifyCardLink('https://cdn.example.com/uploads/storefront.jpg', {
        sourceType: 'official_menu',
      }),
    ).toMatchObject({ label: 'Website', kind: 'website' });
    expect(
      classifyCardLink('https://phospot.example.com/images/food-hero.jpg'),
    ).toMatchObject({ label: 'Website', kind: 'website' });
    expect(
      classifyCardLink('http://houseofphomenu.com/menu3.jpg'),
    ).toMatchObject({ label: 'Menu', kind: 'menu' });
  });

  it('returns null for Google Maps URLs, invalid schemes, and exact Maps duplicates', () => {
    expect(
      classifyCardLink('https://www.google.com/maps/search/?api=1&query=Pho'),
    ).toBeNull();
    expect(classifyCardLink('chain-clone://restaurant/99')).toBeNull();
    expect(classifyCardLink('javascript:alert(1)')).toBeNull();
    expect(
      classifyCardLink('https://custom-maps.example.org/place/123', {
        googleMapsUri: 'http://www.custom-maps.example.org/place/123/',
      }),
    ).toBeNull();
  });
});

describe('resolveCardSourceLink & resolveCardMapsLink', () => {
  it('prefers primaryDish.sourceUrl over evidence.sourceUrl over websiteUri', () => {
    const restaurant = makeRestaurant({
      websiteUri: 'https://testnoodle.example.com/',
      evidence: {
        ...makeRestaurant().evidence,
        sourceUrl: 'https://testnoodle.example.com/about',
      },
    });
    const primaryDish = makeDish({
      sourceUrl: 'https://order.toasttab.com/online/test-noodle',
    });

    expect(resolveCardSourceLink(restaurant, primaryDish)).toEqual({
      url: 'https://order.toasttab.com/online/test-noodle',
      label: 'Online Menu',
      kind: 'ordering',
    });
  });

  it('falls back to websiteUri honestly without inheriting pdf_menu/ocr_menu sourceType', () => {
    const restaurant = makeRestaurant({
      websiteUri: 'https://testnoodle.example.com/',
      evidence: {
        ...makeRestaurant().evidence,
        sourceUrl: 'https://www.google.com/maps/search/?api=1&query=Test+Noodle',
        sourceType: 'pdf_menu',
      },
    });
    const brokenDish = makeDish({
      sourceUrl: 'chain-clone://restaurant/55',
    });

    expect(resolveCardSourceLink(restaurant, brokenDish)).toEqual({
      url: 'https://testnoodle.example.com/',
      label: 'Website',
      kind: 'website',
    });
  });

  it('does not bleed evidence.sourceType onto a Choice C3 primaryDish with a different sourceUrl', () => {
    const pdfRestaurant = makeRestaurant({
      websiteUri: 'https://spot.example.com/',
      evidence: {
        ...makeRestaurant().evidence,
        sourceUrl: 'https://spot.example.com/dinner.pdf',
        sourceLabel: 'Menu (PDF)',
        sourceType: 'pdf_menu',
      },
    });

    // Different HTML menu dish URL -> Menu (NOT Menu (PDF))
    expect(
      resolveCardSourceLink(
        pdfRestaurant,
        makeDish({ sourceUrl: 'https://spot.example.com/lunch-menu' }),
      ),
    ).toEqual({
      url: 'https://spot.example.com/lunch-menu',
      label: 'Menu',
      kind: 'menu',
    });

    // Different Toast ordering dish URL -> Online Menu (NOT Menu (PDF))
    expect(
      resolveCardSourceLink(
        pdfRestaurant,
        makeDish({ sourceUrl: 'https://order.toasttab.com/online/spot' }),
      ),
    ).toEqual({
      url: 'https://order.toasttab.com/online/spot',
      label: 'Online Menu',
      kind: 'ordering',
    });

    // Different location page dish URL -> Website (NOT Menu (PDF))
    expect(
      resolveCardSourceLink(
        pdfRestaurant,
        makeDish({ sourceUrl: 'https://spot.example.com/locations/san-jose' }),
      ),
    ).toEqual({
      url: 'https://spot.example.com/locations/san-jose',
      label: 'Website',
      kind: 'website',
    });

    // Matching extensionless Drive PDF URL -> inherits pdf_menu -> Menu (PDF)
    const drivePdfRestaurant = makeRestaurant({
      evidence: {
        ...makeRestaurant().evidence,
        sourceUrl: 'https://drive.google.com/file/d/12345/view',
        sourceLabel: 'Menu (PDF)',
        sourceType: 'pdf_menu',
      },
    });
    expect(
      resolveCardSourceLink(
        drivePdfRestaurant,
        makeDish({ sourceUrl: 'https://drive.google.com/file/d/12345/view' }),
      ),
    ).toEqual({
      url: 'https://drive.google.com/file/d/12345/view',
      label: 'Menu (PDF)',
      kind: 'menu',
    });
  });

  it('returns null when only invalid or Google Maps links exist, or for cuisine_only tier', () => {
    const mapsOnly = makeRestaurant({
      websiteUri: null,
      evidence: {
        ...makeRestaurant().evidence,
        sourceUrl: 'https://maps.google.com/?cid=123',
      },
    });
    expect(resolveCardSourceLink(mapsOnly, makeDish({ sourceUrl: 'chain-clone://restaurant/1' }))).toBeNull();

    const unverified = makeRestaurant({
      websiteUri: 'https://testnoodle.example.com/menu',
      evidence: {
        ...makeRestaurant().evidence,
        tier: 'cuisine_only',
        sourceUrl: null,
        sourceLabel: null,
        sourceType: 'none',
      },
    });
    expect(resolveCardSourceLink(unverified, null)).toBeNull();
  });

  it('validates googleMapsUri via resolveCardMapsLink and sanitizeSourceUrl', () => {
    expect(
      resolveCardMapsLink({
        googleMapsUri: '  https://maps.google.com/?cid=42  ',
      }),
    ).toBe('https://maps.google.com/?cid=42');
    expect(resolveCardMapsLink({ googleMapsUri: '' })).toBeNull();
    expect(
      resolveCardMapsLink({ googleMapsUri: 'javascript:alert(1)' }),
    ).toBeNull();

    expect(sanitizeSourceUrl('chain-clone://restaurant/7')).toBeNull();
    expect(
      sanitizeSourceUrl('https://www.google.com/maps/place/Test'),
    ).toBeNull();
    expect(
      sanitizeSourceUrl('  https://example.com/menu  '),
    ).toBe('https://example.com/menu');
  });
});

describe('Backend producer link honesty (placesHydrator, verifier, mockData)', () => {
  let cache: DishCacheDb | null = null;

  afterEach(() => {
    cache?.close();
    cache = null;
  });

  it('placesHydrator sanitizes chain-clone/Maps URLs and never emits Menu Index for homepages or non-menus', async () => {
    cache = new DishCacheDb(':memory:', 60_000);
    const makeLocal = (
      id: number,
      dishUrl: string | null,
      websiteUrl: string | null,
    ): LocalMatchedRestaurant => ({
      shardId: 'bay-area',
      restaurantId: id,
      placeId: `local:bay-area:${id}`,
      matchTier: 'confirmed_menu',
      name: `Spot ${id}`,
      address: '100 Main St',
      city: 'San Jose',
      postalCode: '95112',
      lat: 37.33,
      lng: -121.88,
      phone: null,
      websiteUrl,
      sourceType: 'official_site',
      distanceMiles: 1.0,
      bestRrfScore: 0.05,
      bestVectorScore: 0.85,
      matchedDishes: [
        {
          dishId: 100 + id,
          name: 'Súp Cua',
          canonicalName: 'sup cua',
          nativeName: null,
          price: '$13.00',
          description: 'Crab soup',
          sourceUrl: dishUrl,
          clusterKey: 'sup_cua',
        },
      ],
      clusterLabels: new Map([['sup_cua', 'Súp Cua']]),
    });

    const hydrated = await hydrateLocalRestaurants(
      [
        makeLocal(1, 'chain-clone://restaurant/99', 'https://chain.example.com/'),
        makeLocal(2, 'https://www.google.com/maps/search/?api=1&query=Spot+2', null),
        makeLocal(3, 'https://spot3.example.com/', 'https://spot3.example.com/'),
        makeLocal(4, 'https://spot4.example.com/menu.pdf', 'https://spot4.example.com/'),
        makeLocal(5, 'https://order.toasttab.com/online/spot5', null),
        makeLocal(6, 'https://www.instagram.com/spot6/', null),
      ],
      cache,
      { skipNetwork: true },
    );

    const byId = new Map(hydrated.restaurants.map((r) => [r.placeId, r]));

    // 1. chain-clone:// stripped from matchedDishes, falls back to homepage labeled Website
    const r1 = byId.get('local:bay-area:1')!;
    expect(r1.matchedDishes?.[0].sourceUrl).toBeNull();
    expect(r1.evidence.sourceUrl).toBe('https://chain.example.com/');
    expect(r1.evidence.sourceLabel).toBe('Website');

    // 2. Google Maps URL stripped completely (no duplicate Maps link)
    const r2 = byId.get('local:bay-area:2')!;
    expect(r2.matchedDishes?.[0].sourceUrl).toBeNull();
    expect(r2.evidence.sourceUrl).toBeNull();
    expect(r2.evidence.sourceLabel).toBeNull();
    expect(resolveCardSourceLink(r2, r2.matchedDishes?.[0])).toBeNull();

    // 3. Homepage labeled Website, never Menu Index / Menu
    const r3 = byId.get('local:bay-area:3')!;
    expect(r3.evidence.sourceLabel).toBe('Website');

    // 4. PDF menu labeled Menu (PDF) with pdf_menu sourceType
    const r4 = byId.get('local:bay-area:4')!;
    expect(r4.evidence.sourceLabel).toBe('Menu (PDF)');
    expect(r4.evidence.sourceType).toBe('pdf_menu');

    // 5. Toast ordering labeled Online Menu with delivery_menu sourceType
    const r5 = byId.get('local:bay-area:5')!;
    expect(r5.evidence.sourceLabel).toBe('Online Menu');
    expect(r5.evidence.sourceType).toBe('delivery_menu');

    // 6. Instagram labeled Instagram
    const r6 = byId.get('local:bay-area:6')!;
    expect(r6.evidence.sourceLabel).toBe('Instagram');
  });

  it('placesHydrator falls through matchedDishes[1..n], preserves ocr_menu, validates googleMapsUri, and backfills cross-shard merges', async () => {
    cache = new DishCacheDb(':memory:', 60_000);

    const makeMultiDishLocal = (
      overrides: Partial<LocalMatchedRestaurant> & {
        restaurantId: number;
        placeId: string;
        matchedDishes: MatchedMenuDish[];
      },
    ): LocalMatchedRestaurant => ({
      shardId: 'bay-area',
      matchTier: 'confirmed_menu',
      name: `Spot ${overrides.restaurantId}`,
      address: '100 Main St',
      city: 'San Jose',
      postalCode: '95112',
      lat: 37.33,
      lng: -121.88,
      phone: null,
      websiteUrl: null,
      sourceType: 'official_site',
      distanceMiles: 1.0,
      bestRrfScore: 0.05,
      bestVectorScore: 0.85,
      clusterLabels: new Map([['sup_cua', 'Súp Cua']]),
      ...overrides,
    });

    // Seed hydrated place with empty googleMapsUri & cross-shard shared Google Place ID
    await cache.upsertPlace({
      placeId: 'ChIJ-empty-maps',
      name: 'Empty Maps Spot',
      address: '200 Main St, San Jose, CA 95112',
      city: 'San Jose',
      lat: 37.33,
      lng: -121.88,
      rating: 4.4,
      ratingCount: 50,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '10:00 AM – 9:00 PM',
      websiteUri: 'https://spot-empty-maps.example.com/',
      googleMapsUri: '',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    });
    await cache.setPlaceLink('bay-area:10', 'ChIJ-empty-maps');

    await cache.upsertPlace({
      placeId: 'ChIJ-cross-shard',
      name: 'Border Noodle House',
      address: '300 Border Rd, San Jose, CA 95112',
      city: 'San Jose',
      lat: 37.34,
      lng: -121.89,
      rating: 4.6,
      ratingCount: 120,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '11:00 AM – 9:00 PM',
      websiteUri: null,
      googleMapsUri: 'https://maps.google.com/?cid=999999',
      cuisineLabel: 'Vietnamese Restaurant',
      reviews: [],
      updatedAt: Date.now(),
    });
    await cache.setPlaceLink('bay-area:11', 'ChIJ-cross-shard');
    await cache.setPlaceLink('south-bay:12', 'ChIJ-cross-shard');

    const hydrated = await hydrateLocalRestaurants(
      [
        // matchedDishes[0] is chain-clone://, matchedDishes[1] is valid menu URL
        makeMultiDishLocal({
          restaurantId: 1,
          placeId: 'local:bay-area:1',
          websiteUrl: 'https://spot1.example.com/',
          matchedDishes: [
            makeDish({ dishId: 1, sourceUrl: 'chain-clone://restaurant/1' }),
            makeDish({ dishId: 2, name: 'Phở', canonicalName: 'pho', sourceUrl: 'https://spot1.example.com/menu' }),
          ],
        }),
        // matchedDishes[0] is Maps URL, matchedDishes[1] is Toast ordering URL
        makeMultiDishLocal({
          restaurantId: 2,
          placeId: 'local:bay-area:2',
          websiteUrl: 'https://spot2.example.com/',
          matchedDishes: [
            makeDish({ dishId: 3, sourceUrl: 'https://maps.google.com/?cid=2' }),
            makeDish({ dishId: 4, name: 'Phở', canonicalName: 'pho', sourceUrl: 'https://order.toasttab.com/online/spot2' }),
          ],
        }),
        // matchedDishes[0] is null, matchedDishes[1] is PDF menu
        makeMultiDishLocal({
          restaurantId: 3,
          placeId: 'local:bay-area:3',
          matchedDishes: [
            makeDish({ dishId: 5, sourceUrl: null }),
            makeDish({ dishId: 6, name: 'Phở', canonicalName: 'pho', sourceUrl: 'https://spot3.example.com/lunch.pdf' }),
          ],
        }),
        // Indexed photo_ocr CDN image preserves sourceType: 'ocr_menu' and matches resolveCardSourceLink
        makeMultiDishLocal({
          restaurantId: 4,
          placeId: 'local:bay-area:4',
          sourceType: 'photo_ocr',
          websiteUrl: 'https://spot4.example.com/',
          matchedDishes: [
            makeDish({ dishId: 7, sourceUrl: 'https://cdn.example.com/uploads/scan-1.jpg' }),
          ],
        }),
        // Indexed photo_ocr falling back to websiteUri does NOT wrongly emit ocr_menu
        makeMultiDishLocal({
          restaurantId: 5,
          placeId: 'local:bay-area:5',
          sourceType: 'photo_ocr',
          websiteUrl: 'https://spot5.example.com/',
          matchedDishes: [
            makeDish({ dishId: 8, sourceUrl: 'chain-clone://restaurant/5' }),
          ],
        }),
        // Hydrated place with empty "" googleMapsUri falls back cleanly to fallbackMapsUri
        makeMultiDishLocal({
          restaurantId: 10,
          placeId: 'local:bay-area:10',
          matchedDishes: [
            makeDish({ dishId: 9, sourceUrl: 'https://spot-empty-maps.example.com/menu' }),
          ],
        }),
        // Cross-shard merge: shard A lacks links, shard B provides valid menu + websiteUri
        makeMultiDishLocal({
          shardId: 'bay-area',
          restaurantId: 11,
          placeId: 'local:bay-area:11',
          websiteUrl: null,
          matchedDishes: [
            makeDish({ dishId: 10, name: 'Súp Cua', canonicalName: 'sup cua', sourceUrl: 'chain-clone://restaurant/11' }),
          ],
        }),
        makeMultiDishLocal({
          shardId: 'south-bay',
          restaurantId: 12,
          placeId: 'local:south-bay:12',
          websiteUrl: 'https://border-noodle.example.com/',
          matchedDishes: [
            makeDish({ dishId: 11, name: 'Bún Bò Huế', canonicalName: 'bun bo hue', sourceUrl: 'https://border-noodle.example.com/menu' }),
          ],
        }),
      ],
      cache,
      { skipNetwork: true },
    );

    const byId = new Map(hydrated.restaurants.map((r) => [r.placeId, r]));

    // 1. Falls through to matchedDishes[1] Menu
    const r1 = byId.get('local:bay-area:1')!;
    expect(r1.evidence.sourceUrl).toBe('https://spot1.example.com/menu');
    expect(r1.evidence.sourceLabel).toBe('Menu');
    expect(resolveCardSourceLink(r1, r1.matchedDishes?.[0])).toMatchObject({
      url: 'https://spot1.example.com/menu',
      label: 'Menu',
      kind: 'menu',
    });

    // 2. Falls through to matchedDishes[1] Toast Online Menu
    const r2 = byId.get('local:bay-area:2')!;
    expect(r2.evidence.sourceUrl).toBe('https://order.toasttab.com/online/spot2');
    expect(r2.evidence.sourceLabel).toBe('Online Menu');
    expect(r2.evidence.sourceType).toBe('delivery_menu');

    // 3. Falls through to matchedDishes[1] PDF Menu
    const r3 = byId.get('local:bay-area:3')!;
    expect(r3.evidence.sourceUrl).toBe('https://spot3.example.com/lunch.pdf');
    expect(r3.evidence.sourceLabel).toBe('Menu (PDF)');
    expect(r3.evidence.sourceType).toBe('pdf_menu');

    // 4. Indexed photo_ocr preserves ocr_menu so frontend agrees on Menu
    const r4 = byId.get('local:bay-area:4')!;
    expect(r4.evidence.sourceUrl).toBe('https://cdn.example.com/uploads/scan-1.jpg');
    expect(r4.evidence.sourceLabel).toBe('Menu');
    expect(r4.evidence.sourceType).toBe('ocr_menu');
    expect(resolveCardSourceLink(r4, r4.matchedDishes?.[0])).toEqual({
      url: 'https://cdn.example.com/uploads/scan-1.jpg',
      label: 'Menu',
      kind: 'menu',
    });

    // 5. Website fallback from photo_ocr record does NOT emit ocr_menu
    const r5 = byId.get('local:bay-area:5')!;
    expect(r5.evidence.sourceUrl).toBe('https://spot5.example.com/');
    expect(r5.evidence.sourceLabel).toBe('Website');
    expect(r5.evidence.sourceType).toBe('official_menu');

    // 6. Empty hydrated googleMapsUri falls back to valid Google Maps search URL
    const rEmptyMaps = byId.get('ChIJ-empty-maps')!;
    expect(resolveCardMapsLink(rEmptyMaps)).toMatch(
      /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/,
    );

    // 7. Cross-shard same-tier merge backfills websiteUri and evidence source link
    const rCross = byId.get('ChIJ-cross-shard')!;
    expect(rCross.websiteUri).toBe('https://border-noodle.example.com/');
    expect(rCross.evidence.sourceUrl).toBe('https://border-noodle.example.com/menu');
    expect(rCross.evidence.sourceLabel).toBe('Menu');
    expect(resolveCardSourceLink(rCross, rCross.matchedDishes?.[0])).toEqual({
      url: 'https://border-noodle.example.com/menu',
      label: 'Menu',
      kind: 'menu',
    });
  });

  it('verifier never duplicates googleMapsUri on cuisine search, Google Reviews, or uncited mentions', async () => {
    cache = new DishCacheDb(':memory:', 60_000);

    const makeCandidate = (
      placeId: string,
      websiteUri: string | null,
      reviews: CandidatePlace['reviews'] = [],
    ): CandidatePlace => ({
      placeId,
      name: `Restaurant ${placeId}`,
      address: '100 Main St, San Jose, CA 95112',
      city: 'San Jose',
      lat: 37.3382,
      lng: -121.8863,
      distanceMiles: 0.5,
      rating: 4.5,
      ratingCount: 150,
      priceLevel: '$$',
      isOpenNow: true,
      todayHours: '11:00 AM – 9:00 PM',
      websiteUri,
      googleMapsUri: `https://maps.google.com/?q=place_id:${placeId}`,
      cuisineLabel: 'Vietnamese Restaurant',
      reviews,
      updatedAt: Date.now(),
      isDirectDishHit: false,
    });

    // 1. Broad cuisine search: no fallback to googleMapsUri
    const { results: cuisineOut } = await verifyCandidateWave({
      candidates: [
        makeCandidate('c-no-site', null),
        makeCandidate('c-homepage', 'https://pho-home.example.com/'),
        makeCandidate('c-social', 'https://www.instagram.com/phospot/'),
      ],
      expansion: {
        rawQuery: 'vietnamese',
        queryType: 'cuisine',
        canonicalName: 'Vietnamese',
        variants: ['vietnamese'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['Vietnamese restaurant'],
      },
      cache,
      refresh: true,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: () => {},
      onProgress: () => {},
    });

    expect(cuisineOut[0].evidence.sourceUrl).toBeNull();
    expect(cuisineOut[0].evidence.sourceLabel).toBeNull();
    expect(cuisineOut[1].evidence.sourceUrl).toBe('https://pho-home.example.com/');
    expect(cuisineOut[1].evidence.sourceLabel).toBe('Website');
    expect(cuisineOut[2].evidence.sourceUrl).toBe('https://www.instagram.com/phospot/');
    expect(cuisineOut[2].evidence.sourceLabel).toBe('Instagram');

    // 2. Free Places Google Review hit: sourceUrl must be null (not googleMapsUri)
    const { results: reviewOut } = await verifyCandidateWave({
      candidates: [
        makeCandidate('c-review', null, [
          {
            text: 'Their Súp Cua is delicious and packed with real crab meat!',
            rating: 5,
            relativeTime: 'a week ago',
          },
        ]),
      ],
      expansion: {
        rawQuery: 'sup cua',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp cua', 'sup cua'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['Súp Cua'],
      },
      cache,
      refresh: true,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: () => {},
      onProgress: () => {},
    });

    expect(reviewOut[0].evidence.tier).toBe('mentioned');
    expect(reviewOut[0].evidence.sourceType).toBe('google_review');
    expect(reviewOut[0].evidence.sourceUrl).toBeNull();
    expect(reviewOut[0].evidence.sourceLabel).toBeNull();

    // 3. Live grounding: null URL on mentioned does not fall back to googleMapsUri;
    //    Reddit URL gets honest 'Reddit' label; confirmed_menu with Maps URL is rejected.
    const { results: groundedOut } = await verifyCandidateWave({
      candidates: [
        makeCandidate('c-mention-null', null),
        makeCandidate('c-mention-reddit', null),
        makeCandidate('c-confirmed-maps', null),
      ],
      expansion: {
        rawQuery: 'sup cua',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp cua', 'sup cua'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['Súp Cua'],
      },
      cache,
      refresh: true,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: () => {},
      onProgress: () => {},
      verifyGroundingBatchFn: async () => ({
        matches: new Map([
          [
            'c-mention-null',
            {
              placeId: 'c-mention-null',
              tier: 'mentioned',
              matchedItemName: 'Súp Cua',
              price: null,
              snippet: 'Diners mention crab soup on weekends.',
              sourceUrl: null,
              sourceLabel: 'Web Menu / Reviews',
              sourceType: 'web_review',
              modifierMatch: false,
            },
          ],
          [
            'c-mention-reddit',
            {
              placeId: 'c-mention-reddit',
              tier: 'mentioned',
              matchedItemName: 'Súp Cua',
              price: '$12',
              snippet: 'Great crab soup per r/SanJose.',
              sourceUrl: 'https://www.reddit.com/r/SanJose/comments/123/sup_cua',
              sourceLabel: 'Official Menu',
              sourceType: 'reddit',
              modifierMatch: false,
            },
          ],
          [
            'c-confirmed-maps',
            {
              placeId: 'c-confirmed-maps',
              tier: 'confirmed_menu',
              matchedItemName: 'Súp Cua',
              price: '$12',
              snippet: 'Listed on Google Maps.',
              sourceUrl: 'https://maps.google.com/?q=place_id:c-confirmed-maps',
              sourceLabel: 'Official Menu',
              sourceType: 'official_menu',
              modifierMatch: false,
            },
          ],
        ]),
        respondedPlaceIds: new Set([
          'c-mention-null',
          'c-mention-reddit',
          'c-confirmed-maps',
        ]),
        succeeded: true,
      }),
    });

    const gById = new Map(groundedOut.map((r) => [r.placeId, r]));
    expect(gById.get('c-mention-null')!.evidence.tier).toBe('mentioned');
    expect(gById.get('c-mention-null')!.evidence.sourceUrl).toBeNull();
    expect(gById.get('c-mention-null')!.evidence.sourceLabel).toBeNull();

    expect(gById.get('c-mention-reddit')!.evidence.sourceLabel).toBe('Reddit');
    expect(gById.get('c-confirmed-maps')!.evidence.tier).toBe('cuisine_only');
    expect(gById.get('c-confirmed-maps')!.evidence.sourceUrl).toBeNull();

    // 4. Extensionless scanned PDF OCR keeps sourceType: 'pdf_menu' and agrees with resolveCardSourceLink
    const { results: ocrOut } = await verifyCandidateWave({
      candidates: [
        makeCandidate('c-ocr-drive-pdf', 'https://drive-spot.example.com/'),
      ],
      expansion: {
        rawQuery: 'sup cua',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp cua', 'sup cua'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['Súp Cua'],
      },
      cache,
      refresh: true,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: () => {},
      onProgress: () => {},
      fetchRestaurantMenuFn: async () => ({
        extractedText: '',
        sourceUrl: 'https://drive.google.com/file/d/12345/view',
        sourceType: 'pdf_menu',
        scannedMedia: {
          bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
          mediaKind: 'pdf',
          url: 'https://drive.google.com/file/d/12345/view',
        },
      }),
      extractDishFromMenuMediaFn: async () => ({
        found: true,
        isSimilarCousin: false,
        matchedItemName: 'Súp Cua',
        price: '$14.00',
        snippet: 'Súp Cua — Crab and asparagus soup $14.00',
        modifierMatch: false,
      }),
    });

    expect(ocrOut[0].evidence.tier).toBe('confirmed_menu');
    expect(ocrOut[0].evidence.sourceUrl).toBe(
      'https://drive.google.com/file/d/12345/view',
    );
    expect(ocrOut[0].evidence.sourceLabel).toBe('Menu (PDF)');
    expect(ocrOut[0].evidence.sourceType).toBe('pdf_menu');
    expect(resolveCardSourceLink(ocrOut[0])).toEqual({
      url: 'https://drive.google.com/file/d/12345/view',
      label: 'Menu (PDF)',
      kind: 'menu',
    });

    // 5. Legacy verification_cache hits are re-sanitized on read and candidate websiteUri is sanitized
    await cache.setVerification(
      'c-legacy-maps-review',
      'Súp Cua',
      {
        tier: 'mentioned',
        matchedItemName: 'Súp Cua',
        price: null,
        snippet: 'Great crab soup',
        sourceUrl: 'https://maps.google.com/?q=place_id:c-legacy-maps-review',
        sourceLabel: 'Google Reviews',
        sourceType: 'google_review',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: false,
      },
      [],
    );
    await cache.setVerification(
      'c-legacy-homepage-official',
      'Súp Cua',
      {
        tier: 'confirmed_menu',
        matchedItemName: 'Súp Cua',
        price: '$12.50',
        snippet: 'Crab soup',
        sourceUrl: 'https://legacy-home.example.com/',
        sourceLabel: 'Official Menu',
        sourceType: 'official_menu',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: false,
      },
      [],
    );
    await cache.setVerification(
      'c-legacy-cuisine-only',
      'Súp Cua',
      {
        tier: 'cuisine_only',
        matchedItemName: null,
        price: null,
        snippet: null,
        sourceUrl: 'https://legacy-unverified.example.com/menu',
        sourceLabel: 'Official Menu',
        sourceType: 'none',
        modifierMatch: false,
        verifiedAt: Date.now(),
        fromCache: false,
      },
      [],
    );

    const { results: legacyCacheOut } = await verifyCandidateWave({
      candidates: [
        makeCandidate(
          'c-legacy-maps-review',
          'https://maps.google.com/?q=place_id:c-legacy-maps-review',
        ),
        makeCandidate(
          'c-legacy-homepage-official',
          'https://legacy-home.example.com/',
        ),
        makeCandidate('c-legacy-cuisine-only', 'javascript:alert(1)'),
      ],
      expansion: {
        rawQuery: 'sup cua',
        queryType: 'dish',
        canonicalName: 'Súp Cua',
        variants: ['súp cua', 'sup cua'],
        modifiers: [],
        inferredCuisine: 'Vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['Súp Cua'],
      },
      cache,
      refresh: false,
      counters: { cacheHits: 0, bedrockCalls: 0, geminiGroundingCalls: 0 },
      onResult: () => {},
      onProgress: () => {},
    });

    const legacyById = new Map(legacyCacheOut.map((r) => [r.placeId, r]));
    const legacyMaps = legacyById.get('c-legacy-maps-review')!;
    expect(legacyMaps.evidence.sourceUrl).toBeNull();
    expect(legacyMaps.evidence.sourceLabel).toBeNull();
    expect(legacyMaps.websiteUri).toBeNull();
    expect(resolveCardSourceLink(legacyMaps)).toBeNull();

    const legacyHome = legacyById.get('c-legacy-homepage-official')!;
    expect(legacyHome.evidence.sourceUrl).toBe('https://legacy-home.example.com/');
    expect(legacyHome.evidence.sourceLabel).toBe('Website');

    const legacyCuisineOnly = legacyById.get('c-legacy-cuisine-only')!;
    expect(legacyCuisineOnly.evidence.sourceUrl).toBeNull();
    expect(legacyCuisineOnly.evidence.sourceLabel).toBeNull();
    expect(legacyCuisineOnly.websiteUri).toBeNull();
  });

  it('mockData.ts has honest, valid, non-Maps-duplicating source links across all mock entries and queries', () => {
    const queries: DishExpansion[] = [
      {
        rawQuery: 'sup cua',
        queryType: 'dish',
        canonicalName: 'sup cua',
        variants: ['sup cua'],
        modifiers: [],
        inferredCuisine: 'vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['sup cua'],
      },
      {
        rawQuery: 'bun bo hue',
        queryType: 'dish',
        canonicalName: 'bun bo hue',
        variants: ['bun bo hue'],
        modifiers: [],
        inferredCuisine: 'vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['bun bo hue'],
      },
      {
        rawQuery: 'banh cuon',
        queryType: 'dish',
        canonicalName: 'banh cuon',
        variants: ['banh cuon'],
        modifiers: [],
        inferredCuisine: 'vietnamese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['banh cuon'],
      },
      {
        rawQuery: 'xiao long bao',
        queryType: 'dish',
        canonicalName: 'xiao long bao',
        variants: ['xiao long bao'],
        modifiers: [],
        inferredCuisine: 'taiwanese',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['xiao long bao'],
      },
      {
        rawQuery: 'khao soi',
        queryType: 'dish',
        canonicalName: 'khao soi',
        variants: ['khao soi'],
        modifiers: [],
        inferredCuisine: 'thai',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['khao soi'],
      },
      {
        rawQuery: 'birria tacos',
        queryType: 'dish',
        canonicalName: 'birria tacos',
        variants: ['birria tacos'],
        modifiers: [],
        inferredCuisine: 'mexican',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['birria tacos'],
      },
      {
        rawQuery: 'restaurant',
        queryType: 'cuisine',
        canonicalName: 'Restaurant',
        variants: ['restaurant'],
        modifiers: [],
        inferredCuisine: 'restaurant',
        relatedCousins: [],
        openLateRequested: false,
        searchQueries: ['restaurant'],
      },
    ];

    let totalChecked = 0;
    for (const expansion of queries) {
      const results = getMockRestaurantsForQuery({
        expansion,
        lat: 37.55,
        lng: -122.15,
        radiusMiles: 60,
      });
      expect(results.length).toBeGreaterThan(0);

      for (const r of results) {
        totalChecked++;
        expect(resolveCardMapsLink(r), `${r.placeId} googleMapsUri`).not.toBeNull();
        if (r.evidence.sourceUrl !== null) {
          expect(
            isGoogleMapsUrl(r.evidence.sourceUrl),
            `${r.placeId} (${expansion.rawQuery}) sourceUrl must not be Google Maps`,
          ).toBe(false);
          expect(
            urlsReferToSameDestination(r.evidence.sourceUrl, r.googleMapsUri),
            `${r.placeId} (${expansion.rawQuery}) sourceUrl must not duplicate googleMapsUri`,
          ).toBe(false);
          const classified = classifyCardLink(r.evidence.sourceUrl, {
            sourceType: r.evidence.sourceType,
            googleMapsUri: r.googleMapsUri,
          });
          expect(
            classified,
            `${r.placeId} (${expansion.rawQuery}) sourceUrl must classify cleanly`,
          ).not.toBeNull();
          expect(
            r.evidence.sourceLabel,
            `${r.placeId} (${expansion.rawQuery}) sourceLabel must match honest classification`,
          ).toBe(classified!.label);
        }
      }
    }
    expect(totalChecked).toBeGreaterThanOrEqual(30);
  });
});
