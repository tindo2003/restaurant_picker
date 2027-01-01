import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MenuStore } from './db/store.js';
import { BudgetTracker } from './budget.js';
import {
  assessPageGeoFit,
  assessUrlGeoFit,
  runGeoAuditStage,
  type GeoTarget,
} from './discover/geoValidator.js';
import {
  pickBestLiveCandidate,
  probeCandidateUrl,
  runResolveStage,
} from './discover/urlResolver.js';
import { buildOvertureSpatialIndex, type OverturePlace } from './discover/overture.js';
import { computeL2NormInt8, quantizeToInt8 } from './db/vector.js';
import { normalizeText, sha256 } from './utils/text.js';

function makeResponse(
  body: string,
  options: { status?: number; url?: string; contentType?: string } = {},
): Response {
  const res = new Response(body, {
    status: options.status ?? 200,
    headers: {
      'content-type': options.contentType ?? 'text/html; charset=utf-8',
    },
  });
  if (options.url) {
    Object.defineProperty(res, 'url', { value: options.url, configurable: true });
  }
  return res;
}

describe('Phase 2 Geo-Validation — URL heuristics (assessUrlGeoFit)', () => {
  const phoPasteurSj: GeoTarget = {
    name: 'PHO PASTEUR',
    address: '1818 TULLY RD',
    city: 'SAN JOSE',
    postal_code: '95122',
    phone: '+14082745678',
    state: 'CA',
  };

  const phoTayDoSj: GeoTarget = {
    name: 'PHO TAY DO',
    address: '2481 BERRYESSA RD',
    city: 'SAN JOSE',
    postal_code: '95133',
    phone: '+14089265555',
    state: 'CA',
  };

  it('rejects phopasteurboston.net/menu-boston.html for San Jose Pho Pasteur & Pho Tay Do', () => {
    const r1 = assessUrlGeoFit(
      'https://www.phopasteurboston.net/menu-boston.html',
      phoPasteurSj,
    );
    assert.equal(r1.verdict, 'reject');
    assert.ok(r1.detectedStates.includes('MA'));
    assert.ok(r1.detectedCities.includes('boston'));
    assert.ok(r1.confidence >= 0.85);

    const r2 = assessUrlGeoFit(
      'https://www.phopasteurboston.net/menu-boston.html',
      phoTayDoSj,
    );
    assert.equal(r2.verdict, 'reject');
    assert.ok(r2.detectedStates.includes('MA'));
    assert.ok(r2.detectedCities.includes('boston'));
  });

  it('rejects obvious out-of-state city and state slugs in host or path', () => {
    const badUrls = [
      'https://seattlepho.com/menu',
      'https://order.toasttab.com/online/pho-house-houston-tx',
      'https://example.com/locations/ny/manhattan-menu',
      'https://phobrooklyn.com/',
      'https://chicagonoodlehouse.net/menu',
      'https://www.example.com/store-ma-02111',
      'https://www.phopasteurboston.net/cha-ca-boston.html',
      'https://www.phopasteurboston.net/ca-phe-boston.html',
    ];
    for (const url of badUrls) {
      const res = assessUrlGeoFit(url, phoPasteurSj);
      assert.equal(res.verdict, 'reject', `Expected reject for ${url}, got ${res.verdict}`);
    }
  });

  it('does NOT false-positive on Vietnamese/Spanish food slugs or restaurant names containing US cities', () => {
    // Vietnamese/Spanish slugs ending in -mi, -ga, -de, -la, -ne, or foreign cuisine cities
    const safeMenuUrls = [
      'https://banh-mi-oven.com/banh-mi',
      'https://phogaannam.com/pho-ga',
      'https://cafedeolla.com/tacos-de-asada',
      'https://laplazataqueria.com/la-plaza',
      'https://bonekitchen.com/bo-ne',
      'https://phohanoi.com/menu',
      'https://bunbohueannam.com/',
      'https://saigonkitchensj.com/',
    ];
    for (const url of safeMenuUrls) {
      const res = assessUrlGeoFit(url, phoPasteurSj);
      assert.equal(res.verdict, 'pass', `Expected pass for ${url}, got ${res.verdict} (${res.reasons.join(', ')})`);
    }

    // Restaurant name legitimately contains "New York", "Boston", "Texas", or "Philly"
    const nyPizzaTarget: GeoTarget = {
      name: 'NEW YORK STYLE PIZZA',
      address: '2120 S BASCOM AVE',
      city: 'SAN JOSE',
      postal_code: '95124',
      phone: '408-555-1212',
      state: 'CA',
    };
    assert.equal(
      assessUrlGeoFit('https://www.newyorkstylepizza.com/menu', nyPizzaTarget).verdict,
      'pass',
    );

    const bostonMarketTarget: GeoTarget = {
      name: 'BOSTON MARKET',
      address: '1050 BLOSSOM HILL RD',
      city: 'SAN JOSE',
      postal_code: '95123',
      state: 'CA',
    };
    assert.equal(
      assessUrlGeoFit('https://www.bostonmarket.com/locations/san-jose-ca/', bostonMarketTarget)
        .verdict,
      'pass',
    );

    const texasTarget: GeoTarget = {
      name: 'TEXAS ROADHOUSE',
      address: '5000 ALMADEN EXPY',
      city: 'SAN JOSE',
      postal_code: '95118',
      state: 'CA',
    };
    assert.equal(
      assessUrlGeoFit('https://www.texasroadhouse.com/menu', texasTarget).verdict,
      'pass',
    );

    // Street-name exemption (San Jose has a Boston Ave)
    const bostonAveShop: GeoTarget = {
      name: 'CAFE EXPRESS',
      address: '123 BOSTON AVE',
      city: 'SAN JOSE',
      postal_code: '95128',
      state: 'CA',
    };
    assert.equal(
      assessUrlGeoFit('https://bostonavecafe.com/', bostonAveShop).verdict,
      'pass',
    );
  });

  it('safely handles malformed percent-encoded URLs and escalates foreign TLD + state slug to reject', () => {
    // Malformed percent-encodings must not throw URIError
    const safeMalformed = assessUrlGeoFit(
      'https://phohanoi.com/menu-100%-beef%2',
      phoPasteurSj,
    );
    assert.equal(safeMalformed.verdict, 'pass');

    const badMalformed = assessUrlGeoFit(
      'https://www.phopasteurboston.net/menu-100%-boston.html',
      phoPasteurSj,
    );
    assert.equal(badMalformed.verdict, 'reject');

    // Single foreign ccTLD without city/state stays suspicious
    const singleForeign = assessUrlGeoFit('https://phopasteur.ca/menu', phoPasteurSj);
    assert.equal(singleForeign.verdict, 'suspicious');

    // Foreign ccTLD + trailing state slug escalates to reject
    const foreignPlusState = assessUrlGeoFit(
      'https://phopasteur.co.uk/menu-ny',
      phoPasteurSj,
    );
    assert.equal(foreignPlusState.verdict, 'reject');
    assert.ok(foreignPlusState.confidence >= 0.85);
    assert.ok(foreignPlusState.detectedStates.includes('NY'));
  });
});

describe('Phase 2 Geo-Validation — Page content & JSON-LD (assessPageGeoFit)', () => {
  const phoPasteurSj: GeoTarget = {
    name: 'PHO PASTEUR',
    address: '1818 TULLY RD',
    city: 'SAN JOSE',
    postal_code: '95122',
    phone: '(408) 274-5678',
    state: 'CA',
  };

  it('rejects Boston Pho Pasteur HTML with MA ZIP, JSON-LD, and 617 area code', () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>Pho Pasteur Boston - Authentic Vietnamese Cuisine</title>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Restaurant",
              "name": "Pho Pasteur",
              "telephone": "+1-617-482-7467",
              "address": {
                "@type": "PostalAddress",
                "streetAddress": "682 Washington St",
                "addressLocality": "Boston",
                "addressRegion": "MA",
                "postalCode": "02111"
              }
            }
          </script>
        </head>
        <body>
          <h1>Pho Pasteur — Chinatown Boston</h1>
          <p>682 Washington St, Boston, MA 02111 | Call (617) 482-7467</p>
          <p>Pho Dac Biet $15.95 | Bun Bo Hue $16.50</p>
        </body>
      </html>
    `;
    const res = assessPageGeoFit({
      url: 'https://www.phopasteurboston.net/menu-boston.html',
      htmlOrText: html,
      target: phoPasteurSj,
    });
    assert.equal(res.verdict, 'reject');
    assert.ok(res.confidence >= 0.9);
    assert.ok(res.detectedStates.includes('MA'));
    assert.ok(res.detectedCities.includes('boston'));
  });

  it('rejects neutral domain whose HTML/text reveals out-of-state address or exclusively out-of-state area codes', () => {
    // JSON-LD TX address on neutral URL
    const txHtml = `
      <html>
        <head>
          <script type="application/ld+json">
            {"@type":"Restaurant","address":{"@type":"PostalAddress","addressLocality":"Houston","addressRegion":"TX","postalCode":"77072"}}
          </script>
        </head>
        <body><p>Welcome to Pho Pasteur! Best pho in town.</p></body>
      </html>
    `;
    const txRes = assessPageGeoFit({
      url: 'https://www.phopasteur.com/menu',
      htmlOrText: txHtml,
      target: phoPasteurSj,
    });
    assert.equal(txRes.verdict, 'reject');
    assert.ok(txRes.detectedStates.includes('TX'));

    // Plain snapshot text with only NYC area code and no CA signals
    const nyText = `Pho Pasteur Menu\nOrder by phone: (212) 555-0199\nPho Tai $16 | Spring Rolls $8`;
    const nyRes = assessPageGeoFit({
      url: 'https://www.phopasteur.com/menu',
      htmlOrText: nyText,
      target: phoPasteurSj,
    });
    assert.equal(nyRes.verdict, 'reject');
    assert.ok(nyRes.detectedStates.includes('NY'));
  });

  it('passes legitimate San Jose Vietnamese site with 408 area code and San Jose, CA 95122', () => {
    const sjHtml = `
      <html>
        <head><title>Pho Ha Noi - San Jose Vietnamese Restaurant</title></head>
        <body>
          <h1>Pho Ha Noi</h1>
          <p>969 Story Rd, San Jose, CA 95122</p>
          <p>Phone: (408) 295-8888</p>
          <p>Pho Dac Biet $17.50 | Bun Bo Hue $18.00</p>
        </body>
      </html>
    `;
    const res = assessPageGeoFit({
      url: 'https://phohanoi.com/menu',
      htmlOrText: sjHtml,
      target: {
        name: 'PHO HA NOI',
        address: '969 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        phone: '408-295-8888',
        state: 'CA',
      },
    });
    assert.equal(res.verdict, 'pass');
    assert.ok(res.confidence >= 0.9);
    assert.ok(res.detectedStates.includes('CA'));
  });

  it('passes "New York Style Pizza" in San Jose with CA address and rejects it if pointing to Brooklyn, NY', () => {
    const nyPizzaTarget: GeoTarget = {
      name: 'NEW YORK STYLE PIZZA',
      address: '2120 S BASCOM AVE',
      city: 'SAN JOSE',
      postal_code: '95124',
      phone: '(408) 555-1212',
      state: 'CA',
    };

    const legitHtml = `
      <html>
        <head><title>New York Style Pizza — San Jose, CA</title></head>
        <body>
          <h1>New York Style Pizza</h1>
          <p>2120 S Bascom Ave, San Jose, CA 95124 • (408) 555-1212</p>
          <p>Authentic Brooklyn Thin Crust & New York Slices</p>
        </body>
      </html>
    `;
    const okRes = assessPageGeoFit({
      url: 'https://www.newyorkstylepizza.com/',
      htmlOrText: legitHtml,
      target: nyPizzaTarget,
    });
    assert.equal(okRes.verdict, 'pass');

    // Same restaurant name, but erroneously resolved to an actual Brooklyn NY shop
    const wrongStateHtml = `
      <html>
        <head>
          <title>New York Style Pizza - Brooklyn</title>
          <script type="application/ld+json">
            {"@type":"Restaurant","address":{"@type":"PostalAddress","streetAddress":"450 Atlantic Ave","addressLocality":"Brooklyn","addressRegion":"NY","postalCode":"11217"}}
          </script>
        </head>
        <body>
          <p>450 Atlantic Ave, Brooklyn, NY 11217 | (718) 555-0144</p>
        </body>
      </html>
    `;
    const badRes = assessPageGeoFit({
      url: 'https://www.newyorkstylepizza.com/',
      htmlOrText: wrongStateHtml,
      target: nyPizzaTarget,
    });
    assert.equal(badRes.verdict, 'reject');
    assert.ok(badRes.detectedStates.includes('NY'));
  });

  it('does NOT false-positive on culinary style titles or minimal SPA shells without addresses', () => {
    const styleTitleHtml = `
      <html>
        <head><title>Tony's Pizzeria - Authentic New York Style Pizza & Philly Cheesesteak</title></head>
        <body><div id="root">Loading menu...</div></body>
      </html>
    `;
    const styleRes = assessPageGeoFit({
      url: 'https://tonyspizzeria.com/',
      htmlOrText: styleTitleHtml,
      target: {
        name: "TONY'S PIZZERIA",
        address: '100 MAIN ST',
        city: 'SAN JOSE',
        postal_code: '95113',
        state: 'CA',
      },
    });
    assert.equal(styleRes.verdict, 'pass');

    // Minimal SPA shell
    const spaRes = assessPageGeoFit({
      url: 'https://order.toasttab.com/online/local-pho-spot',
      htmlOrText: '<html><head><title>Order Online</title></head><body><div id="app"></div></body></html>',
      target: phoPasteurSj,
    });
    assert.equal(spaRes.verdict, 'pass');
  });

  it('does NOT false-positive on wine-list Non-Vintage labels like "Champagne, France, NV" (San Ho Won SF)', () => {
    const sfTarget = {
      name: 'San Ho Won',
      address: '2170 Bryant St',
      city: 'SAN FRANCISCO',
      postal_code: '94110',
      state: 'CA',
    };
    const wineMenuRes = assessPageGeoFit({
      url: 'https://sanhowon.com/menu',
      htmlOrText:
        'San Ho Won Korean Charcoal BBQ\nSparkling Wine: Billecart-Salmon Brut Reserve, Champagne, France, NV $28\nGalbi $52',
      target: sfTarget,
    });
    assert.equal(wineMenuRes.verdict, 'pass');

    // Genuine Nevada city (`Las Vegas, NV`) must still reject
    const vegasRes = assessPageGeoFit({
      url: 'https://lobsterme.com/menu',
      htmlOrText: 'Lobster Me — 3663 Las Vegas Blvd S, Las Vegas, NV 89109 (702) 555-1234',
      target: sfTarget,
    });
    assert.equal(vegasRes.verdict, 'reject');
    assert.ok(vegasRes.detectedStates.includes('NV'));
  });
});

describe('Phase 2 Geo-Audit Stage — dry-run & quarantine cleanup (runGeoAuditStage)', () => {
  function buildTestStore(): {
    store: MenuStore;
    ids: {
      phoPasteurBad: number;
      phoTayDoBad: number;
      phoHaNoiGood: number;
      nyPizzaGood: number;
    };
  } {
    const store = new MenuStore(':memory:');

    // 1. Corrupt: Pho Pasteur SJ resolved to phopasteurboston.net
    const phoPasteurBad = store.upsertRestaurant({
      external_id: 'geo-bad-1',
      name: 'PHO PASTEUR',
      address: '1818 TULLY RD',
      city: 'SAN JOSE',
      postal_code: '95122',
      phone: '408-274-5678',
      website_url: 'https://www.phopasteurboston.net/menu-boston.html',
      website_source: 'nova_grounding',
      source_type: 'official_site',
      fallback_url: 'https://www.yelp.com/biz/pho-pasteur-boston',
      is_golden: true,
    });
    const snap1 = store.upsertSnapshot({
      restaurant_id: phoPasteurBad,
      source_url: 'https://www.phopasteurboston.net/menu-boston.html',
      source_type: 'official_site',
      fetch_tier: 'static_html',
      raw_text:
        'Pho Pasteur Boston\n682 Washington St, Boston, MA 02111\n(617) 482-7467\nBoston Special Lobster Pho $22',
      content_hash: sha256('boston-1'),
    });
    store.replaceDishesForRestaurant(phoPasteurBad, snap1, sha256('boston-1'), [
      {
        raw_name: 'Boston Special Lobster Pho',
        canonical_name: 'Boston Special Lobster Pho',
        native_name: null,
        category: 'Pho',
        description: 'Boston clam and lobster pho',
        price_raw: '$22.00',
        price_min_cents: 2200,
        price_max_cents: 2200,
        variants: [],
        is_addon: false,
        flavor_tags: ['savory'],
        dietary_tags: [],
        source_url: 'https://www.phopasteurboston.net/menu-boston.html',
      },
    ]);
    store.updateRestaurantCrawlStatus(phoPasteurBad, 'extracted');
    store.updateJob(phoPasteurBad, 'resolve', 'done');
    store.updateJob(phoPasteurBad, 'crawl', 'done');
    store.updateJob(phoPasteurBad, 'extract', 'done');

    // Add a dish_embedding row to verify ON DELETE CASCADE
    const badDishId = store.getDishesForRestaurant(phoPasteurBad)[0].id;
    const vec = quantizeToInt8([0.4, 0.5, 0.6, 0.3]);
    store.upsertDishEmbeddingsBatch([
      {
        dish_id: badDishId,
        model_id: 'test-model',
        dims: 4,
        text_hash: 'h1',
        vector_i8: new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength),
        l2_norm: computeL2NormInt8(vec),
      },
    ]);

    // 2. Corrupt: Pho Tay Do SJ with neutral URL but Boston snapshot text
    const phoTayDoBad = store.upsertRestaurant({
      external_id: 'geo-bad-2',
      name: 'PHO TAY DO',
      address: '2481 BERRYESSA RD',
      city: 'SAN JOSE',
      postal_code: '95133',
      website_url: 'https://www.phopasteur-example.net/menu',
      website_source: 'nova_grounding',
      source_type: 'official_site',
    });
    const snap2 = store.upsertSnapshot({
      restaurant_id: phoTayDoBad,
      source_url: 'https://www.phopasteur-example.net/menu',
      source_type: 'official_site',
      fetch_tier: 'static_html',
      raw_text:
        'Visit us at 682 Washington St, Boston, MA 02111. Tel: (617) 482-7467. Quincy Chowder Bowl $14',
      content_hash: sha256('boston-2'),
    });
    store.replaceDishesForRestaurant(phoTayDoBad, snap2, sha256('boston-2'), [
      {
        raw_name: 'Quincy Chowder Bowl',
        canonical_name: 'Quincy Chowder Bowl',
        native_name: null,
        category: 'Soup',
        description: 'New England chowder',
        price_raw: '$14.00',
        price_min_cents: 1400,
        price_max_cents: 1400,
        variants: [],
        is_addon: false,
        flavor_tags: ['creamy'],
        dietary_tags: [],
        source_url: 'https://www.phopasteur-example.net/menu',
      },
    ]);
    store.updateRestaurantCrawlStatus(phoTayDoBad, 'extracted');
    store.updateJob(phoTayDoBad, 'resolve', 'done');
    store.updateJob(phoTayDoBad, 'crawl', 'done');
    store.updateJob(phoTayDoBad, 'extract', 'done');

    // 3. Healthy: Pho Ha Noi SJ
    const phoHaNoiGood = store.upsertRestaurant({
      external_id: 'geo-good-1',
      name: 'PHO HA NOI',
      address: '969 STORY RD',
      city: 'SAN JOSE',
      postal_code: '95122',
      phone: '408-295-8888',
      website_url: 'https://phohanoi.com/',
      website_source: 'overture',
      source_type: 'official_site',
      is_golden: true,
    });
    const snap3 = store.upsertSnapshot({
      restaurant_id: phoHaNoiGood,
      source_url: 'https://phohanoi.com/',
      source_type: 'official_site',
      fetch_tier: 'static_html',
      raw_text: 'Pho Ha Noi\n969 Story Rd, San Jose, CA 95122\n(408) 295-8888\nPho Dac Biet $17.50',
      content_hash: sha256('sj-good-1'),
    });
    store.replaceDishesForRestaurant(phoHaNoiGood, snap3, sha256('sj-good-1'), [
      {
        raw_name: 'Pho Dac Biet',
        canonical_name: 'Pho Dac Biet',
        native_name: 'Phở Đặc Biệt',
        category: 'Pho',
        description: 'Combination beef noodle soup',
        price_raw: '$17.50',
        price_min_cents: 1750,
        price_max_cents: 1750,
        variants: [],
        is_addon: false,
        flavor_tags: ['aromatic'],
        dietary_tags: [],
        source_url: 'https://phohanoi.com/',
      },
    ]);
    store.updateRestaurantCrawlStatus(phoHaNoiGood, 'extracted');

    // 4. Healthy: New York Style Pizza SJ (must NOT false-positive!)
    const nyPizzaGood = store.upsertRestaurant({
      external_id: 'geo-good-2',
      name: 'NEW YORK STYLE PIZZA',
      address: '2120 S BASCOM AVE',
      city: 'SAN JOSE',
      postal_code: '95124',
      phone: '408-555-1212',
      website_url: 'https://www.newyorkstylepizza.com/',
      website_source: 'overture',
      source_type: 'official_site',
    });
    const snap4 = store.upsertSnapshot({
      restaurant_id: nyPizzaGood,
      source_url: 'https://www.newyorkstylepizza.com/',
      source_type: 'official_site',
      fetch_tier: 'static_html',
      raw_text:
        'New York Style Pizza\n2120 S Bascom Ave, San Jose, CA 95124\n(408) 555-1212\nPepperoni Slice $5.50',
      content_hash: sha256('sj-good-2'),
    });
    store.replaceDishesForRestaurant(nyPizzaGood, snap4, sha256('sj-good-2'), [
      {
        raw_name: 'New York Pepperoni Slice',
        canonical_name: 'New York Pepperoni Slice',
        native_name: null,
        category: 'Pizza',
        description: 'Crispy thin crust slice',
        price_raw: '$5.50',
        price_min_cents: 550,
        price_max_cents: 550,
        variants: [],
        is_addon: false,
        flavor_tags: ['crispy'],
        dietary_tags: [],
        source_url: 'https://www.newyorkstylepizza.com/',
      },
    ]);
    store.updateRestaurantCrawlStatus(nyPizzaGood, 'extracted');

    return {
      store,
      ids: { phoPasteurBad, phoTayDoBad, phoHaNoiGood, nyPizzaGood },
    };
  }

  it('defaults to dry-run reporting without modifying the database', () => {
    const { store, ids } = buildTestStore();
    try {
      const dryReport = runGeoAuditStage(store);
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.inspected, 4);
      assert.equal(dryReport.passed, 2);
      assert.equal(dryReport.rejected, 2);
      assert.equal(dryReport.quarantined, 0);
      assert.equal(dryReport.dishesRemoved, 0);
      assert.equal(dryReport.flagged.length, 2);

      const flaggedIds = new Set(dryReport.flagged.map((f) => f.id));
      assert.ok(flaggedIds.has(ids.phoPasteurBad));
      assert.ok(flaggedIds.has(ids.phoTayDoBad));
      assert.ok(!flaggedIds.has(ids.phoHaNoiGood));
      assert.ok(!flaggedIds.has(ids.nyPizzaGood));

      // Verify DB was NOT modified
      const r1 = store.getRestaurantById(ids.phoPasteurBad)!;
      assert.equal(r1.website_url, 'https://www.phopasteurboston.net/menu-boston.html');
      assert.equal(r1.crawl_status, 'extracted');
      assert.equal(store.getDishesForRestaurant(ids.phoPasteurBad).length, 1);
      assert.equal(store.getSnapshotsForRestaurant(ids.phoPasteurBad).length, 1);

      // Verify onlyGolden filter works
      const goldenOnly = runGeoAuditStage(store, { onlyGolden: true });
      assert.equal(goldenOnly.inspected, 2);
      assert.equal(goldenOnly.rejected, 1);
      assert.equal(goldenOnly.flagged[0].id, ids.phoPasteurBad);
    } finally {
      store.close();
    }
  });

  it('with quarantine: true clears corrupt URLs, dishes, embeddings, snapshots, extraction_state, FTS5, and resets crawl_status to pending', () => {
    const { store, ids } = buildTestStore();
    try {
      // Confirm quarantined dish is searchable BEFORE quarantine
      assert.equal(store.searchDishes('Boston Special Lobster Pho').length, 1);

      const res = runGeoAuditStage(store, { quarantine: true });
      assert.equal(res.dryRun, false);
      assert.equal(res.inspected, 4);
      assert.equal(res.passed, 2);
      assert.equal(res.rejected, 2);
      assert.equal(res.quarantined, 2);
      assert.equal(res.dishesRemoved, 2);
      assert.equal(res.snapshotsRemoved, 2);
      assert.ok(res.flagged.every((f) => f.quarantined));

      for (const badId of [ids.phoPasteurBad, ids.phoTayDoBad]) {
        const rec = store.getRestaurantById(badId)!;
        assert.equal(rec.website_url, null);
        assert.equal(rec.website_source, null);
        assert.equal(rec.source_type, null);
        assert.equal(rec.fallback_url, null);
        assert.equal(rec.crawl_status, 'pending');
        assert.ok(rec.error_reason?.startsWith('geo_quarantined:'));

        assert.equal(store.getDishesForRestaurant(badId).length, 0);
        assert.equal(store.getSnapshotsForRestaurant(badId).length, 0);

        const extState = store.db
          .prepare('SELECT * FROM extraction_state WHERE restaurant_id = ?')
          .get(badId);
        assert.equal(extState, undefined);

        const jobs = store.db
          .prepare('SELECT stage, status FROM crawl_jobs WHERE restaurant_id = ?')
          .all(badId) as Array<{ stage: string; status: string }>;
        assert.ok(jobs.length >= 3);
        assert.ok(jobs.every((j) => j.status === 'pending'));
      }

      // Cascaded dish_embeddings are deleted
      const embCount = (
        store.db.prepare('SELECT COUNT(*) AS cnt FROM dish_embeddings').get() as {
          cnt: number;
        }
      ).cnt;
      assert.equal(embCount, 0);

      // FTS5 no longer returns quarantined dishes, while healthy dishes remain searchable
      assert.equal(store.searchDishes('Boston Special Lobster Pho').length, 0);
      assert.equal(store.searchDishes('Quincy Chowder Bowl').length, 0);
      assert.equal(store.searchDishes('Pho Dac Biet').length, 1);
      assert.equal(store.searchDishes('New York Pepperoni Slice').length, 1);

      // Quarantined restaurants are re-queued for resolve stage
      const pendingResolveIds = new Set(
        store.getRestaurantsForStage('resolve').map((r) => r.id),
      );
      assert.ok(pendingResolveIds.has(ids.phoPasteurBad));
      assert.ok(pendingResolveIds.has(ids.phoTayDoBad));

      // Healthy restaurants remain untouched
      assert.equal(
        store.getRestaurantById(ids.phoHaNoiGood)!.website_url,
        'https://phohanoi.com/',
      );
      assert.equal(
        store.getRestaurantById(ids.nyPizzaGood)!.website_url,
        'https://www.newyorkstylepizza.com/',
      );
    } finally {
      store.close();
    }
  });
});

describe('Phase 2 Forward-Looking Geo-Guard — urlResolver integration', () => {
  const phoPasteurTarget: GeoTarget = {
    name: 'PHO PASTEUR',
    address: '1818 TULLY RD',
    city: 'SAN JOSE',
    postal_code: '95122',
    phone: '408-274-5678',
    state: 'CA',
  };

  it('pickBestLiveCandidate rejects wrong-city URL without fetching it and picks live San Jose fallback', async () => {
    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('phopasteursj.com')) {
        return makeResponse(
          '<html><title>Pho Pasteur San Jose</title><body>1818 Tully Rd, San Jose, CA 95122 (408) 274-5678</body></html>',
          { url },
        );
      }
      return makeResponse('Not Found', { status: 404, url });
    };

    const picked = await pickBestLiveCandidate(
      [
        'https://www.phopasteurboston.net/menu-boston.html',
        'https://www.phopasteursj.com/menu',
      ],
      [],
      {
        target: phoPasteurTarget,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
      },
    );

    assert.equal(picked.primaryUrl, 'https://www.phopasteursj.com/menu');
    assert.equal(picked.geoRejectedCount, 1);
    assert.ok(!fetchedUrls.some((u) => u.includes('phopasteurboston.net')));
    assert.ok(fetchedUrls.some((u) => u.includes('phopasteursj.com')));
  });

  it('probeCandidateUrl rejects neutral domain whose homepage HTML or redirect belongs to Boston, MA', async () => {
    const bostonBodyFetch: typeof fetch = async (input) =>
      makeResponse(
        `<html><head><title>Pho Pasteur - Boston</title></head><body>682 Washington St, Boston, MA 02111 (617) 482-7467</body></html>`,
        { url: String(input) },
      );

    const probe1 = await probeCandidateUrl(
      'https://www.phopasteur.com/',
      phoPasteurTarget,
      { fetchFn: bostonBodyFetch, skipSsrfCheck: true },
    );
    assert.equal(probe1.reachable, false);
    assert.equal(probe1.geoRejected, true);
    assert.equal(probe1.geoAssessment?.verdict, 'reject');

    // Redirect to wrong-city URL
    const redirectFetch: typeof fetch = async () =>
      makeResponse('<html><body>Menu</body></html>', {
        url: 'https://www.phopasteurboston.net/menu-boston.html',
      });
    const probe2 = await probeCandidateUrl(
      'https://www.phopasteur.com/',
      phoPasteurTarget,
      { fetchFn: redirectFetch, skipSsrfCheck: true },
    );
    assert.equal(probe2.reachable, false);
    assert.equal(probe2.geoRejected, true);

    // WAF 403 on clean Bay Area domain still counts as reachable (for Playwright)
    const wafFetch: typeof fetch = async (input) =>
      makeResponse('Just a moment...', { status: 403, url: String(input) });
    const probe3 = await probeCandidateUrl(
      'https://www.phohanoi.com/',
      phoPasteurTarget,
      { fetchFn: wafFetch, skipSsrfCheck: true },
    );
    assert.equal(probe3.reachable, true);
    assert.equal(probe3.geoRejected, false);
  });

  it('runResolveStage blocks wrong-city nova_grounding & Overture URLs before saving to restaurants.website_url', async () => {
    const store = new MenuStore(':memory:');
    try {
      const badGroundId = store.upsertRestaurant({
        external_id: 'res-geo-1',
        name: 'PHO PASTEUR',
        address: '1818 TULLY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        lat: 37.319,
        lng: -121.812,
        phone: '408-274-5678',
      });

      const goodOvId = store.upsertRestaurant({
        external_id: 'res-geo-2',
        name: 'PHO HA NOI',
        address: '969 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        lat: 37.33165,
        lng: -121.85682,
        phone: '408-295-8888',
      });

      const overturePlaces: OverturePlace[] = [
        {
          id: 'ov-good',
          name: 'Pho Ha Noi',
          normalized_name: normalizeText('Pho Ha Noi'),
          lat: 37.33165,
          lng: -121.85682,
          websites: ['https://phohanoi.com/'],
          socials: [],
          phones: ['4082958888'],
          category: 'vietnamese_restaurant',
        },
        {
          id: 'ov-bad',
          name: 'Pho Pasteur',
          normalized_name: normalizeText('Pho Pasteur'),
          lat: 37.319,
          lng: -121.812,
          websites: ['https://www.phopasteurboston.net/menu-boston.html'],
          socials: [],
          phones: ['4082745678'],
          category: 'vietnamese_restaurant',
        },
      ];
      const overtureIndex = buildOvertureSpatialIndex(overturePlaces);

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('phohanoi.com')) {
          return makeResponse(
            '<html><title>Pho Ha Noi San Jose</title><body>969 Story Rd, San Jose, CA 95122 (408) 295-8888</body></html>',
            { url },
          );
        }
        return makeResponse(
          '<html><title>Pho Pasteur Boston</title><body>682 Washington St, Boston, MA 02111 (617) 482-7467</body></html>',
          { url },
        );
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runResolveStage(store, budget, {
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => ({
          official_url: 'https://www.phopasteurboston.net/menu-boston.html',
          ordering_url: 'https://www.phopasteur-boston-neutral.com/order',
          link_hub_url: null,
          fallback_url: 'https://www.yelp.com/biz/pho-pasteur-boston',
          citation_urls: [],
          permanently_closed: false,
          inputTokens: 100,
          outputTokens: 50,
        }),
      });

      assert.equal(summary.processed, 2);
      assert.equal(summary.resolvedOverture, 1);
      assert.equal(summary.resolvedGrounding, 0);
      assert.equal(summary.noWebsite, 1);
      assert.ok(summary.geoRejected >= 3);

      const badRec = store.getRestaurantById(badGroundId)!;
      assert.equal(badRec.website_url, null);
      assert.equal(badRec.fallback_url, null);
      assert.equal(badRec.crawl_status, 'no_website');

      const goodRec = store.getRestaurantById(goodOvId)!;
      assert.equal(goodRec.website_url, 'https://phohanoi.com/');
      assert.equal(goodRec.crawl_status, 'resolved');
    } finally {
      store.close();
    }
  });

  it('pickBestLiveCandidate prefers a clean first_party_ordering URL when official_site returns SiteGround HTTP 202 CAPTCHA', async () => {
    const ducHuongTarget: GeoTarget = {
      name: 'DUC HUONG SANDWICHES / BAKERY',
      address: '1020 STORY RD C',
      city: 'SAN JOSE',
      postal_code: '95122',
      phone: '408-286-2222',
      state: 'CA',
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('duchuongsandwiches.com')) {
        const res = new Response(
          '<html><head><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=%2F"></head></html>',
          {
            status: 202,
            headers: {
              'content-type': 'text/html',
              'sg-captcha': 'challenge',
            },
          },
        );
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url.includes('order.online')) {
        return makeResponse(
          '<html><title>Duc Huong Sandwiches San Jose</title><body>1020 Story Rd, San Jose, CA 95122 Banh Mi Dac Biet $8.50</body></html>',
          { url },
        );
      }
      return makeResponse('Not Found', { status: 404, url });
    };

    // When both CAPTCHA-gated official site and clean order.online exist -> prefer order.online
    const pickedWithOrdering = await pickBestLiveCandidate(
      [
        'https://duchuongsandwiches.com/',
        'https://order.online/store/duc-huong-sandwiches-san-jose-26326847',
      ],
      [],
      {
        target: ducHuongTarget,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
      },
    );
    assert.equal(
      pickedWithOrdering.primaryUrl,
      'https://order.online/store/duc-huong-sandwiches-san-jose-26326847',
    );
    assert.equal(pickedWithOrdering.primaryType, 'first_party_ordering');

    // When ONLY the CAPTCHA-gated official site exists -> fall back to preserving it as primaryUrl
    const pickedOfficialOnly = await pickBestLiveCandidate(
      ['https://duchuongsandwiches.com/'],
      [],
      {
        target: ducHuongTarget,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
      },
    );
    assert.equal(pickedOfficialOnly.primaryUrl, 'https://duchuongsandwiches.com/');
    assert.equal(pickedOfficialOnly.primaryType, 'official_site');
  });

  it('runResolveStage preserves probe-timed-out and probe-blocked candidate URLs instead of collapsing to no_website', async () => {
    const store = new MenuStore(':memory:');
    try {
      const timeoutId = store.upsertRestaurant({
        external_id: 'res-probe-timeout',
        name: 'DUC HUONG',
        address: '2345 MCKEE RD',
        city: 'SAN JOSE',
        postal_code: '95116',
        lat: 37.367,
        lng: -121.849,
        phone: '+14089299923',
      });

      const blockedId = store.upsertRestaurant({
        external_id: 'res-probe-503',
        name: 'DUC HUONG SANDWICHES / BAKERY',
        address: '1020 STORY RD C',
        city: 'SAN JOSE',
        postal_code: '95122',
        lat: 37.331,
        lng: -121.855,
      });

      const dead404Id = store.upsertRestaurant({
        external_id: 'res-probe-404',
        name: 'DEAD LINK BISTRO',
        address: '123 MAIN ST',
        city: 'SAN JOSE',
        postal_code: '95112',
        lat: 37.338,
        lng: -121.886,
      });

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('duchuong-timeout.example.com')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        if (url.includes('duchuong-503.example.com')) {
          return makeResponse('Service Unavailable', { status: 503, url });
        }
        return makeResponse('Not Found', { status: 404, url });
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runResolveStage(store, budget, {
        skipOverture: true,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async (r) => {
          if (r.address.includes('2345 MCKEE')) {
            return {
              official_url: 'https://duchuong-timeout.example.com/',
              ordering_url: null,
              link_hub_url: null,
              fallback_url: null,
              citation_urls: [],
              permanently_closed: false,
              inputTokens: 100,
              outputTokens: 40,
            };
          }
          if (r.address.includes('1020 STORY')) {
            return {
              official_url: 'https://duchuong-503.example.com/',
              ordering_url: null,
              link_hub_url: null,
              fallback_url: 'https://www.facebook.com/duchuongsandwiches',
              citation_urls: [],
              permanently_closed: false,
              inputTokens: 100,
              outputTokens: 40,
            };
          }
          return {
            official_url: 'https://dead-404.example.com/',
            ordering_url: null,
            link_hub_url: null,
            fallback_url: null,
            citation_urls: [],
            permanently_closed: false,
            inputTokens: 100,
            outputTokens: 40,
          };
        },
      });

      assert.equal(summary.probeFailed, 2);
      assert.equal(summary.noWebsite, 1);

      const timeoutRec = store.getRestaurantById(timeoutId)!;
      assert.equal(timeoutRec.website_url, 'https://duchuong-timeout.example.com/');
      assert.equal(timeoutRec.website_source, 'nova_grounding');
      assert.equal(timeoutRec.crawl_status, 'failed');
      assert.ok(timeoutRec.error_reason?.startsWith('probe_timeout:'));

      const blockedRec = store.getRestaurantById(blockedId)!;
      assert.equal(blockedRec.website_url, 'https://duchuong-503.example.com/');
      assert.equal(blockedRec.fallback_url, 'https://www.facebook.com/duchuongsandwiches');
      assert.equal(blockedRec.crawl_status, 'failed');
      assert.equal(blockedRec.error_reason, 'probe_blocked: HTTP 503');

      // True 404 is NOT preserved as probe_blocked
      const deadRec = store.getRestaurantById(dead404Id)!;
      assert.equal(deadRec.website_url, null);
      assert.equal(deadRec.crawl_status, 'no_website');
      assert.equal(deadRec.error_reason, 'no_website');
    } finally {
      store.close();
    }
  });

  it('pickBestLiveCandidate blocks noisy official_site citation_urls from overwriting WAF-challenged or probe-failed explicit official_url while allowing ordering citations', async () => {
    const target: GeoTarget = {
      name: 'DUC HUONG SANDWICHES / BAKERY',
      address: '1020 STORY RD C',
      city: 'SAN JOSE',
      postal_code: '95122',
      phone: '408-286-2222',
      state: 'CA',
    };

    const probedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      probedUrls.push(url);
      if (url.includes('duchuongsandwiches.com')) {
        const res = new Response(
          '<html><head><meta http-equiv="refresh" content="0;/.well-known/sgcaptcha/?r=%2F"></head></html>',
          {
            status: 202,
            headers: { 'content-type': 'text/html', 'sg-captcha': 'challenge' },
          },
        );
        Object.defineProperty(res, 'url', { value: url });
        return res;
      }
      if (url.includes('duchuong-timeout.example.com')) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      if (url.includes('dead-404.example.com')) {
        return makeResponse('Not Found', { status: 404, url });
      }
      return makeResponse(
        '<html><title>Duc Huong San Jose</title><body>1020 Story Rd, San Jose, CA 95122 Banh Mi $8.50</body></html>',
        { url },
      );
    };

    // Case A1: WAF-challenged explicit official_url + 200 OK blog/aggregator citations -> keep official_url, don't probe blogs
    probedUrls.length = 0;
    const wafVsBlogs = await pickBestLiveCandidate(
      ['https://duchuongsandwiches.com/'],
      [
        'https://sanjosespotlight.com/best-banh-mi-in-san-jose/',
        'https://duc-huong.pops-cafe.com/',
      ],
      { target, fetchFn: mockFetch, skipSsrfCheck: true },
    );
    assert.equal(wafVsBlogs.primaryUrl, 'https://duchuongsandwiches.com/');
    assert.equal(wafVsBlogs.primaryType, 'official_site');
    assert.deepEqual(probedUrls, ['https://duchuongsandwiches.com/']);

    // Case A2: WAF-challenged explicit official_url + 4 noisy blogs + 1 clean clover.com citation -> clover wins (not crowded out by 4-probe cap)
    probedUrls.length = 0;
    const wafVsCloverCitation = await pickBestLiveCandidate(
      ['https://duchuongsandwiches.com/'],
      [
        'https://blog1.example.com/sj-banh-mi',
        'https://blog2.example.com/sj-banh-mi',
        'https://blog3.example.com/sj-banh-mi',
        'https://blog4.example.com/sj-banh-mi',
        'https://www.clover.com/online-ordering/duc-huong-san-jose',
      ],
      { target, fetchFn: mockFetch, skipSsrfCheck: true },
    );
    assert.equal(
      wafVsCloverCitation.primaryUrl,
      'https://www.clover.com/online-ordering/duc-huong-san-jose',
    );
    assert.equal(wafVsCloverCitation.primaryType, 'first_party_ordering');
    assert.deepEqual(probedUrls, [
      'https://duchuongsandwiches.com/',
      'https://www.clover.com/online-ordering/duc-huong-san-jose',
    ]);

    // Case B: Probe-timed-out explicit official_url + 200 OK blog citation -> preserve probeFailedCandidate, don't hijack with blog
    probedUrls.length = 0;
    const timeoutVsBlog = await pickBestLiveCandidate(
      ['https://duchuong-timeout.example.com/'],
      ['https://sanjosespotlight.com/best-banh-mi-in-san-jose/'],
      { target, fetchFn: mockFetch, skipSsrfCheck: true },
    );
    assert.equal(timeoutVsBlog.primaryUrl, null);
    assert.equal(
      timeoutVsBlog.probeFailedCandidate?.url,
      'https://duchuong-timeout.example.com/',
    );
    assert.equal(timeoutVsBlog.probeFailedCandidate?.failureKind, 'timeout');
    assert.deepEqual(probedUrls, ['https://duchuong-timeout.example.com/']);

    // Case C: Truly dead 404 explicit official_url -> still allows falling back to live citation
    const deadVsCitation = await pickBestLiveCandidate(
      ['https://dead-404.example.com/'],
      ['https://real-replacement.example.com/menu'],
      { target, fetchFn: mockFetch, skipSsrfCheck: true },
    );
    assert.equal(
      deadVsCitation.primaryUrl,
      'https://real-replacement.example.com/menu',
    );
  });

  it('runResolveStage does not double-probe a probe-failed Overture URL during nova_grounding fallback and keeps overture website_source', async () => {
    const store = new MenuStore(':memory:');
    try {
      const id = store.upsertRestaurant({
        external_id: 'res-ov-probe-timeout',
        name: 'DUC HUONG',
        address: '2345 MCKEE RD',
        city: 'SAN JOSE',
        postal_code: '95116',
        lat: 37.367,
        lng: -121.849,
      });

      const overtureIndex = buildOvertureSpatialIndex([
        {
          id: 'ov-duc-huong',
          name: 'Duc Huong',
          normalized_name: normalizeText('Duc Huong'),
          lat: 37.367,
          lng: -121.849,
          phones: [],
          websites: ['https://duchuong-ov-timeout.example.com/'],
          socials: [],
          category: 'sandwich_shop',
        },
      ]);

      let ovProbeCount = 0;
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('duchuong-ov-timeout.example.com')) {
          ovProbeCount++;
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return makeResponse('Not Found', { status: 404, url });
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runResolveStage(store, budget, {
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => ({
          official_url: null,
          ordering_url: null,
          link_hub_url: null,
          fallback_url: null,
          citation_urls: [],
          permanently_closed: false,
          inputTokens: 80,
          outputTokens: 30,
        }),
      });

      assert.equal(ovProbeCount, 1);
      assert.equal(summary.probeFailed, 1);
      const rec = store.getRestaurantById(id)!;
      assert.equal(rec.website_url, 'https://duchuong-ov-timeout.example.com/');
      assert.equal(rec.website_source, 'overture');
      assert.equal(rec.crawl_status, 'failed');
      assert.ok(rec.error_reason?.startsWith('probe_timeout:'));
    } finally {
      store.close();
    }
  });

  it('runResolveStage blocks noisy official_site blog citations when Overture URL probe-failed, preserving ovProbeFailed', async () => {
    const store = new MenuStore(':memory:');
    try {
      const id = store.upsertRestaurant({
        external_id: 'res-ov-probe-blog-guard',
        name: 'DUC HUONG',
        address: '2345 MCKEE RD',
        city: 'SAN JOSE',
        postal_code: '95116',
        lat: 37.367,
        lng: -121.849,
      });

      const overtureIndex = buildOvertureSpatialIndex([
        {
          id: 'ov-duc-huong-blog-guard',
          name: 'Duc Huong',
          normalized_name: normalizeText('Duc Huong'),
          lat: 37.367,
          lng: -121.849,
          phones: [],
          websites: ['https://duchuong-ov-timeout.example.com/'],
          socials: [],
          category: 'sandwich_shop',
        },
      ]);

      const probedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        probedUrls.push(url);
        if (url.includes('duchuong-ov-timeout.example.com')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return makeResponse(
          '<html><title>Best Banh Mi in San Jose</title><body>San Jose CA 95116 blog post</body></html>',
          { status: 200, url },
        );
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runResolveStage(store, budget, {
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => ({
          official_url: null,
          ordering_url: null,
          link_hub_url: null,
          fallback_url: null,
          citation_urls: ['https://sanjosespotlight.com/best-banh-mi-in-san-jose/'],
          permanently_closed: false,
          inputTokens: 80,
          outputTokens: 30,
        }),
      });

      assert.deepEqual(probedUrls, ['https://duchuong-ov-timeout.example.com/']);
      assert.equal(summary.probeFailed, 1);
      assert.equal(summary.resolvedGrounding, 0);
      const rec = store.getRestaurantById(id)!;
      assert.equal(rec.website_url, 'https://duchuong-ov-timeout.example.com/');
      assert.equal(rec.website_source, 'overture');
      assert.equal(rec.crawl_status, 'failed');
      assert.ok(rec.error_reason?.startsWith('probe_timeout:'));
    } finally {
      store.close();
    }
  });

  it('runResolveStage allows clean first_party_ordering citation to displace probe-failed Overture URL while skipping blog citations', async () => {
    const store = new MenuStore(':memory:');
    try {
      const id = store.upsertRestaurant({
        external_id: 'res-ov-probe-ordering-citation',
        name: 'DUC HUONG',
        address: '1020 STORY RD',
        city: 'SAN JOSE',
        postal_code: '95122',
        lat: 37.331,
        lng: -121.856,
      });

      const overtureIndex = buildOvertureSpatialIndex([
        {
          id: 'ov-duc-huong-story',
          name: 'Duc Huong',
          normalized_name: normalizeText('Duc Huong'),
          lat: 37.331,
          lng: -121.856,
          phones: [],
          websites: ['https://duchuong-ov-timeout.example.com/'],
          socials: [],
          category: 'sandwich_shop',
        },
      ]);

      const probedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        probedUrls.push(url);
        if (url.includes('duchuong-ov-timeout.example.com')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return makeResponse(
          '<html><title>Duc Huong Sandwiches — San Jose CA 95122</title><body>1020 Story Rd, San Jose, CA 95122. Banh Mi Dac Biet $8.50</body></html>',
          { status: 200, url },
        );
      };

      const budget = new BudgetTracker(10, 0);
      const summary = await runResolveStage(store, budget, {
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => ({
          official_url: null,
          ordering_url: null,
          link_hub_url: null,
          fallback_url: null,
          citation_urls: [
            'https://sanjosespotlight.com/best-banh-mi-in-san-jose/',
            'https://order.online/store/duc-huong-sandwiches-san-jose-12345',
          ],
          permanently_closed: false,
          inputTokens: 80,
          outputTokens: 30,
        }),
      });

      assert.deepEqual(probedUrls, [
        'https://duchuong-ov-timeout.example.com/',
        'https://order.online/store/duc-huong-sandwiches-san-jose-12345',
      ]);
      assert.equal(summary.resolvedGrounding, 1);
      assert.equal(summary.probeFailed, 0);
      const rec = store.getRestaurantById(id)!;
      assert.equal(
        rec.website_url,
        'https://order.online/store/duc-huong-sandwiches-san-jose-12345',
      );
      assert.equal(rec.website_source, 'nova_grounding');
      assert.equal(rec.source_type, 'first_party_ordering');
      assert.equal(rec.crawl_status, 'resolved');
    } finally {
      store.close();
    }
  });

  it('runResolveStage retries preserved ovProbeFailed rows under onlyFailed after a transient grounding error', async () => {
    const store = new MenuStore(':memory:');
    try {
      const id = store.upsertRestaurant({
        external_id: 'res-ov-probe-retry-only-failed',
        name: 'DUC HUONG',
        address: '2345 MCKEE RD',
        city: 'SAN JOSE',
        postal_code: '95116',
        lat: 37.367,
        lng: -121.849,
      });

      const overtureIndex = buildOvertureSpatialIndex([
        {
          id: 'ov-duc-huong-retry',
          name: 'Duc Huong',
          normalized_name: normalizeText('Duc Huong'),
          lat: 37.367,
          lng: -121.849,
          phones: [],
          websites: ['https://duchuong-ov-timeout.example.com/'],
          socials: [],
          category: 'sandwich_shop',
        },
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('duchuong-ov-timeout.example.com')) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return makeResponse(
          '<html><title>Duc Huong — San Jose CA 95116</title><body>2345 McKee Rd, San Jose, CA 95116. Banh Mi $8.50</body></html>',
          { status: 200, url },
        );
      };

      let groundingCalls = 0;
      const budget = new BudgetTracker(10, 0);

      // First run: Overture probe times out, then nova_grounding throws transient Bedrock error
      const firstSummary = await runResolveStage(store, budget, {
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => {
          groundingCalls++;
          throw new Error('ThrottlingException: Rate exceeded');
        },
      });

      assert.equal(groundingCalls, 1);
      assert.equal(firstSummary.failed, 1);
      const afterFirst = store.getRestaurantById(id)!;
      assert.equal(afterFirst.website_url, 'https://duchuong-ov-timeout.example.com/');
      assert.equal(afterFirst.website_source, 'overture');
      assert.equal(afterFirst.crawl_status, 'failed');
      assert.ok(afterFirst.error_reason?.startsWith('resolve_error:'));

      // Second run with onlyFailed: true must retry nova_grounding instead of skipping as alreadySeeded
      const retrySummary = await runResolveStage(store, budget, {
        onlyFailed: true,
        preloadedOvertureIndex: overtureIndex,
        fetchFn: mockFetch,
        skipSsrfCheck: true,
        lookupGroundingFn: async () => {
          groundingCalls++;
          return {
            official_url: null,
            ordering_url: 'https://order.online/store/duc-huong-mckee-999',
            link_hub_url: null,
            fallback_url: null,
            citation_urls: [],
            permanently_closed: false,
            inputTokens: 90,
            outputTokens: 35,
          };
        },
      });

      assert.equal(groundingCalls, 2);
      assert.equal(retrySummary.alreadySeeded, 0);
      assert.equal(retrySummary.resolvedGrounding, 1);
      const afterRetry = store.getRestaurantById(id)!;
      assert.equal(
        afterRetry.website_url,
        'https://order.online/store/duc-huong-mckee-999',
      );
      assert.equal(afterRetry.website_source, 'nova_grounding');
      assert.equal(afterRetry.source_type, 'first_party_ordering');
      assert.equal(afterRetry.crawl_status, 'resolved');
    } finally {
      store.close();
    }
  });

  it('probeCandidateUrl classifies TimeoutError and AbortError by err.name even when message omits timeout/abort', async () => {
    const timeoutFetch: typeof fetch = async () => {
      const err = new Error('operation cancelled by signal');
      err.name = 'TimeoutError';
      throw err;
    };
    const timeoutRes = await probeCandidateUrl(
      'https://slow-site.example.com/',
      undefined,
      { fetchFn: timeoutFetch, skipSsrfCheck: true },
    );
    assert.equal(timeoutRes.reachable, false);
    assert.equal(timeoutRes.failureKind, 'timeout');

    const abortFetch: typeof fetch = async () => {
      const err = new Error('request ended early');
      err.name = 'AbortError';
      throw err;
    };
    const abortRes = await probeCandidateUrl(
      'https://aborted-site.example.com/',
      undefined,
      { fetchFn: abortFetch, skipSsrfCheck: true },
    );
    assert.equal(abortRes.reachable, false);
    assert.equal(abortRes.failureKind, 'timeout');
  });
});


