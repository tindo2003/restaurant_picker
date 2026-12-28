# Bay Area Menu Indexer — Pilot Scorecard

Generated: 2026-12-28T15:04:03.161Z

## 1. Funnel Summary

| Stage | Count | % of Seeded |
|---|---:|---:|
| Total Seeded Restaurants (128 pilot + 18 golden) | 146 | 100.0% |
| Website / Menu URL Resolved | 122 | 83.6% |
| Menu Snapshot Captured (Tier 1–3) | 89 | 61.0% |
| Structured Dishes Extracted | 89 | 61.0% |
| Total Dishes Indexed (Main / All) | 4542 / 4636 | — |
| Dishes with Native Script / Diacritics | 1246 | 26.9% |
| Dishes with Parsed Numeric Price | 2250 | 48.5% |

## 2. Website Resolution & Host Source Breakdown

| Resolver Source | Restaurants |
|---|---:|
| `golden_seed` | 4 |
| `nova_grounding` | 33 |
| `overture` | 94 |
| `none` | 15 |

| Host Source Type | Restaurants |
|---|---:|
| `official_site` | 117 |
| `none` | 15 |
| `third_party_marketplace` | 9 |
| `first_party_ordering` | 5 |

## 3. Acquisition Tier Breakdown

| Fetch Tier | Restaurants | Snapshots |
|---|---:|---:|
| `static_html` | 63 | 169 |
| `playwright` | 32 | 51 |
| `playwright_json` | 14 | 46 |
| `vision_ocr` | 8 | 19 |
| `static_pdf` | 6 | 18 |

## 4. Crawl Status & Failure Taxonomy

| Crawl Status | Count |
|---|---:|
| `extracted` | 89 |
| `failed` | 33 |
| `no_website` | 24 |

| Failure Taxonomy | Count |
|---|---:|
| `no_website` | 15 |
| `blocked_waf` | 14 |
| `marketplace_only` | 9 |
| `dead_domain` | 8 |
| `blocked_robots` | 6 |
| `empty_menu` | 5 |

## 5. Bedrock Usage, Cost & 30k Scale Projection

| Stage | Processed | Input Tokens | Output Tokens | Grounding Calls | Est. Cost (USD) | Duration (s) |
|---|---:|---:|---:|---:|---:|---:|
| `crawl` | 221 | 25,608 | 22,985 | 0 | $0.0651 | 649.0 |
| `extract` | 148 | 281,181 | 404,639 | 0 | $1.0960 | 1550.4 |
| `resolve` | 227 | 31,010 | 16,724 | 87 | $0.4861 | 211.0 |

- **Total Recorded Spend:** $1.6472 (337,799 in / 444,348 out, 2410.4 s)
- **Budget Cap Configured:** $100.00
- **Implied Cost per Indexed Restaurant:** $0.0185
- **Projected 30,000-Restaurant Bay Area Scale Cost:** ~$555.24

## 6. Golden Edge-Case Restaurants

| Name | ZIP | Source Type | Status | Dishes | Note |
|---|---|---|---|---:|---|
| Bui Vien | 95122 | `official_site` | `extracted` | 69 | Plan edge case: Menufy JS ordering SPA (Tier 2 Playwright + JSON) |
| Oc Cay Dua | 95122 | `official_site` | `extracted` | 216 | Plan edge case: large multi-page >4.5MB PDF menu (Tier 3 pdftoppm + Vision OCR) |
| Banh Cuon Tay Ho | 95111 | `official_site` | `extracted` | 63 | Plan edge case: Vietnamese diacritics & sub-page menu |
| Com Tam Thien Huong | 95122 | `official_site` | `extracted` | 119 | Plan edge case: CDN PDF + food-menu vs drink-menu + press-link noise |
| Nam Giao Kitchen | 95122 | `official_site` | `extracted` | 127 | Plan edge case: scanned image menu / missing official website URL resolution |
| Pho Ha Noi | 95122 | `official_site` | `extracted` | 170 | Little Saigon flagship Vietnamese noodle house (URL resolver + ordering platform) |
| Bun Bo Hue An Nam | 95122 | `official_site` | `failed` | 0 | Little Saigon regional specialty / potential missing-website or image menu |
| La Victoria Taqueria | 95112 | `official_site` | `extracted` | 30 | Downtown SJ Mexican classic (HTML/ordering menu + modifiers) |
| Back A Yard Caribbean Grill | 95113 | `official_site` | `extracted` | 256 | Downtown SJ Caribbean (off-domain ordering link test) |
| Olla Cocina | 95110 | `official_site` | `extracted` | 0 | San Pedro Square modern HTML/PDF multi-menu (lunch/dinner/brunch overlap) |
| Jackie's Place | 95112 | `official_site` | `extracted` | 26 | Downtown SJ soul food (Toast/Square/Clover SPA test) |
| Good Karma Artisan Ales & Cafe | 95113 | `official_site` | `failed` | 0 | Downtown SJ vegan cafe + beer list (alcohol penalty vs food keep test) |
| Falafel's Drive-In | 95128 | `official_site` | `extracted` | 0 | West SJ iconic static HTML/PDF menu |
| Straits Restaurant | 95128 | `official_site` | `extracted` | 43 | Santana Row Singaporean multi-page menu + cocktail/wine filtering |
| Bill's Cafe | 95128 | `official_site` | `extracted` | 0 | West SJ large breakfast/lunch menu with size/side variants |
| Taiwan Porridge Kingdom | 95129 | `official_site` | `failed` | 0 | 95129 Taiwanese CJK menu (stinky tofu / CJK bigram FTS5 test) |
| Dan Izakaya Restaurant | 95129 | `official_site` | `extracted` | 226 | 95129 Japanese izakaya (sake/drink vs food menu + Japanese script) |
| Meet Fresh | 95129 | `official_site` | `extracted` | 148 | 95129 Taiwanese dessert/boba/taro balls (dessert/tea keep policy test) |

## 7. Post-Hoc Human Review Sheet

A spreadsheet-friendly review sheet has been written to `reports/review-sheet.csv` covering all golden edge-case restaurants plus a stratified sample of 20 pilot restaurants.
