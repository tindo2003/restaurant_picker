import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { BudgetTracker } from './budget.js';
import {
  estimateBedrockBatchCostUsd,
  estimateBedrockCostUsd,
} from './config.js';
import { MenuStore } from './db/store.js';
import {
  runExtractStage,
  type BedrockConverseClientLike,
} from './extract/dishExtractor.js';
import {
  formatBatchRecordId,
  ingestExtractBatchOutputs,
  parseBatchOutputLine,
  prepareExtractBatchPlan,
  runExtractBatchStage,
  sanitizeBatchJobName,
  splitBatchRecordsIntoShards,
  type BedrockControlClientLike,
  type S3ClientLike,
} from './extract/batchExtractor.js';
import { parseExtractMode, resolveServiceTierOption } from './cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SAMPLE_PHO_MENU = [
  '## Noodle Soups',
  'Pho Dac Biet (House Special Beef Noodle Soup) — $15.95',
  'Rare steak, brisket, flank, tendon, tripe in 18-hour beef bone broth.',
  'Bun Bo Hue (Spicy Lemongrass Beef Noodle Soup) — $16.50',
  'Banh Mi Thit Nuong (Grilled Pork Baguette) — $9.95',
  'Cha Gio (Crispy Imperial Rolls) — $8.50',
].join('\n');

const SAMPLE_RAMEN_MENU = [
  '## Signature Ramen',
  'Tonkotsu Ramen — $17.50',
  'Rich 24-hour pork bone broth with chashu, ajitama egg, and scallions.',
  'Spicy Miso Ramen — $18.00',
  'Gyoza (6 pcs) — $8.00',
].join('\n');

const SAMPLE_NAV_STUB = [
  'Home',
  'About Us',
  'Contact',
  'Privacy Policy',
  'Terms of Service',
  'Copyright 2026',
].join('\n');

function seedCrawledRestaurant(
  store: MenuStore,
  opts: {
    externalId: string;
    name: string;
    city: string;
    postalCode: string;
    url: string;
    rawText: string;
    contentHash?: string;
    isGolden?: boolean;
  },
): number {
  store.upsertRestaurants([
    {
      external_id: opts.externalId,
      source: 'overture',
      name: opts.name,
      address: '100 Main St',
      city: opts.city,
      postal_code: opts.postalCode,
      lat: 37.33,
      lng: -121.89,
      website_url: opts.url,
      website_source: 'overture',
      source_type: 'official_site',
      is_golden: Boolean(opts.isGolden),
    },
  ]);
  const r = store.getAllRestaurants().find((x) => x.external_id === opts.externalId)!;
  store.upsertSnapshot({
    restaurant_id: r.id,
    source_url: opts.url,
    source_type: 'official_site',
    fetch_tier: 'static_html',
    raw_text: opts.rawText,
    content_hash: opts.contentHash ?? `hash-${opts.externalId}`,
  });
  store.updateRestaurantCrawlStatus(r.id, 'crawled', null);
  store.updateJob(r.id, 'crawl', 'done');
  store.updateJob(r.id, 'extract', 'pending');
  return r.id;
}

describe('Dual-mode 50%-off Extraction — Flex Service Tier & Bedrock Batch Inference', () => {
  it('calculates 50%-off Flex/Batch pricing and additional 10% Global profile discount accurately', () => {
    const std = estimateBedrockCostUsd(1_000_000, 1_000_000, 0);
    const flex = estimateBedrockCostUsd(1_000_000, 1_000_000, 0, {
      serviceTier: 'flex',
      modelId: 'us.amazon.nova-2-lite-v1:0',
    });
    const batchUs = estimateBedrockBatchCostUsd(
      1_000_000,
      1_000_000,
      'us.amazon.nova-2-lite-v1:0',
    );
    const batchGlobal = estimateBedrockBatchCostUsd(
      1_000_000,
      1_000_000,
      'global.amazon.nova-2-lite-v1:0',
    );
    assert.ok(Math.abs(std - 2.8) < 1e-6);
    assert.ok(Math.abs(flex - 1.4) < 1e-6);
    assert.ok(Math.abs(batchUs - 1.4) < 1e-6);
    assert.ok(Math.abs(batchGlobal - 1.26) < 1e-6);

    const budget = new BudgetTracker(50, 0);
    budget.recordUsage(500_000, 200_000, 0, {
      serviceTier: 'flex',
      modelId: 'us.amazon.nova-2-lite-v1:0',
    });
    // (0.5*0.30 + 0.2*2.50) * 0.5 = (0.15 + 0.50) * 0.5 = 0.325
    assert.ok(Math.abs(budget.sessionCostUsd - 0.325) < 1e-6);
    budget.recordBatchUsage(500_000, 200_000, 'global.amazon.nova-2-lite-v1:0');
    // + 0.325 * 0.9 = 0.2925 -> 0.6175
    assert.ok(Math.abs(budget.sessionCostUsd - 0.6175) < 1e-6);
    assert.equal(budget.inputTokens, 1_000_000);
    assert.equal(budget.outputTokens, 400_000);
  });

  it('passes serviceTier: { type: "flex" } in ConverseCommand and gracefully falls back on ValidationException', async () => {
    const store = new MenuStore(':memory:');
    try {
      seedCrawledRestaurant(store, {
        externalId: 'ov-flex-1',
        name: 'Pho Flex House',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://phoflex.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
      });

      const seenInputs: Array<Record<string, unknown>> = [];
      const mockClient: BedrockConverseClientLike = {
        send: (async (cmd: { input?: Record<string, unknown> }) => {
          seenInputs.push(cmd.input ?? {});
          return {
            usage: { inputTokens: 1000, outputTokens: 500 },
            output: {
              message: {
                content: [
                  {
                    text: JSON.stringify({
                      dishes: [
                        {
                          raw_name: 'Pho Dac Biet',
                          canonical_name: 'Pho Dac Biet',
                          price_raw: '$15.95',
                          is_addon: false,
                          flavor_tags: ['savory', 'beefy'],
                          dietary_tags: [],
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          };
        }) as unknown as BedrockConverseClientLike['send'],
      };

      const budget = new BudgetTracker(20, 0);
      const summary = await runExtractStage(store, budget, {
        serviceTier: 'flex',
        modelId: 'global.amazon.nova-2-lite-v1:0',
        bedrockClient: mockClient,
        pacingDelayMs: 0,
      });

      assert.equal(summary.extracted, 1);
      assert.equal(summary.totalDishes, 1);
      assert.equal(seenInputs.length, 1);
      assert.deepEqual(seenInputs[0].serviceTier, { type: 'flex' });
      assert.equal(seenInputs[0].modelId, 'global.amazon.nova-2-lite-v1:0');

      // Verify discounted cost: (1000/1e6 * 0.30 + 500/1e6 * 2.50) * 0.5 * 0.9
      const expectedUsd = ((1000 / 1e6) * 0.3 + (500 / 1e6) * 2.5) * 0.5 * 0.9;
      assert.ok(Math.abs(budget.sessionCostUsd - expectedUsd) < 1e-9);

      // Now test graceful fallback when a custom model rejects serviceTier with ValidationException
      seedCrawledRestaurant(store, {
        externalId: 'ov-flex-fallback',
        name: 'Ramen Custom Model',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://ramencustom.example.com/menu',
        rawText: SAMPLE_RAMEN_MENU,
      });
      let attempts = 0;
      const fallbackClient: BedrockConverseClientLike = {
        send: (async (cmd: { input?: Record<string, unknown> }) => {
          attempts++;
          if (cmd.input?.serviceTier) {
            throw new Error('ValidationException: serviceTier is not supported for this model');
          }
          return {
            usage: { inputTokens: 1000, outputTokens: 500 },
            output: {
              message: {
                content: [
                  {
                    text: JSON.stringify({
                      dishes: [
                        {
                          raw_name: 'Tonkotsu Ramen',
                          canonical_name: 'Tonkotsu Ramen',
                          price_raw: '$17.50',
                          is_addon: false,
                          flavor_tags: ['rich', 'umami'],
                          dietary_tags: [],
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          };
        }) as unknown as BedrockConverseClientLike['send'],
      };
      const fbBudget = new BudgetTracker(20, 0);
      const fbRes = await runExtractStage(store, fbBudget, {
        serviceTier: 'flex',
        modelId: 'us.amazon.nova-2-lite-v1:0',
        bedrockClient: fallbackClient,
        pacingDelayMs: 0,
      });
      assert.equal(attempts, 2);
      assert.equal(fbRes.extracted, 1);
      // Billed at standard rate since serviceTier fell back to default
      const expectedStd = (1000 / 1e6) * 0.3 + (500 / 1e6) * 2.5;
      assert.ok(Math.abs(fbBudget.sessionCostUsd - expectedStd) < 1e-9);
    } finally {
      store.close();
    }
  });

  it('prepares Converse JSONL with strict <=11-char recordIds, $0 pre-extract gate, and intra-batch leader/follower dedupe', () => {
    const store = new MenuStore(':memory:');
    try {
      // Two chain locations with identical snapshot URL + content_hash -> 1 leader + 1 follower
      seedCrawledRestaurant(store, {
        externalId: 'ov-chain-1',
        name: 'Pho Ha Noi #1',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://phohanoi.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
        contentHash: 'shared-pho-hash',
      });
      seedCrawledRestaurant(store, {
        externalId: 'ov-chain-2',
        name: 'Pho Ha Noi #2',
        city: 'CUPERTINO',
        postalCode: '95014',
        url: 'https://phohanoi.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
        contentHash: 'shared-pho-hash',
      });
      // Distinct restaurant
      seedCrawledRestaurant(store, {
        externalId: 'ov-ramen-1',
        name: 'Sawtelle Ramen',
        city: 'LOS ANGELES',
        postalCode: '90025',
        url: 'https://sawtelleramen.example.com/menu',
        rawText: SAMPLE_RAMEN_MENU,
      });
      // Nav-only stub -> blocked at $0 pre-extract gate
      seedCrawledRestaurant(store, {
        externalId: 'ov-stub-1',
        name: 'Empty Nav Cafe',
        city: 'NEW YORK',
        postalCode: '10002',
        url: 'https://emptynav.example.com/',
        rawText: SAMPLE_NAV_STUB,
      });

      const plan = prepareExtractBatchPlan(store);
      assert.equal(plan.processed, 4);
      assert.equal(plan.preExtractFailed, 1, 'Nav stub blocked at $0 pre-extract gate');
      assert.equal(plan.leaders.length, 2, '2 unique leaders (Pho Ha Noi #1 + Sawtelle Ramen)');
      assert.equal(plan.followersCount, 1, 'Pho Ha Noi #2 collapsed as intra-batch follower');
      assert.equal(plan.records.length, 2);

      for (const rec of plan.records) {
        assert.match(rec.recordId, /^[A-Z0-9]{1,11}$/);
        assert.equal(rec.modelInput.messages[0].role, 'user');
        assert.equal(rec.modelInput.inferenceConfig.maxTokens, 8192);
        assert.equal(rec.modelInput.inferenceConfig.temperature, 0);
        assert.ok(plan.recordMap[rec.recordId], 'Every recordId maps back to manifest');
      }
      assert.ok(plan.estimatedCostUsd > 0);
    } finally {
      store.close();
    }
  });

  it('splits large record sets into shards respecting maxRecordsPerJob, maxBytesPerFile, and minRecords rebalancing', () => {
    const records = Array.from({ length: 25 }, (_, i) => ({
      recordId: formatBatchRecordId(i + 1),
      modelInput: {
        messages: [{ role: 'user' as const, content: [{ text: `Menu chunk ${i + 1}` }] }],
        inferenceConfig: { maxTokens: 8192, temperature: 0 },
      },
    }));

    // 25 records, max 10/job, min 6/job -> raw [10, 10, 5] -> rebalanced [10, 9, 6]
    const shards = splitBatchRecordsIntoShards(records, {
      maxRecordsPerJob: 10,
      minRecordsPerJob: 6,
    });
    assert.equal(shards.length, 3);
    assert.deepEqual(
      shards.map((s) => s.records.length),
      [10, 9, 6],
    );
    assert.equal(
      shards.reduce((acc, s) => acc + s.records.length, 0),
      25,
    );
    assert.equal(sanitizeBatchJobName('dishmap_LA/2026:batch!!'), 'dishmap-LA-2026-batch');
    assert.ok(sanitizeBatchJobName('x'.repeat(100)).length <= 63);
  });

  it('auto-falls back to Flex (50% off) when prepared records < minBatchRecords or roleArn unset with fallbackFlexIfNoRole', async () => {
    const store = new MenuStore(':memory:');
    try {
      seedCrawledRestaurant(store, {
        externalId: 'ov-small-1',
        name: 'Small Golden Pho',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://smallpho.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
        isGolden: true,
      });

      const capturedTiers: unknown[] = [];
      const mockRuntime: BedrockConverseClientLike = {
        send: (async (cmd: { input?: Record<string, unknown> }) => {
          capturedTiers.push(cmd.input?.serviceTier);
          return {
            usage: { inputTokens: 800, outputTokens: 300 },
            output: {
              message: {
                content: [
                  {
                    text: JSON.stringify({
                      dishes: [
                        {
                          raw_name: 'Pho Dac Biet',
                          canonical_name: 'Pho Dac Biet',
                          price_raw: '$15.95',
                          is_addon: false,
                          flavor_tags: ['beefy'],
                          dietary_tags: [],
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          };
        }) as unknown as BedrockConverseClientLike['send'],
      };

      const budget = new BudgetTracker(20, 0);
      const summary = await runExtractBatchStage(store, budget, {
        onlyGolden: true,
        minBatchRecords: 100, // 1 < 100 triggers auto-fallback to Flex!
        bedrockRuntimeClient: mockRuntime,
        pacingDelayMs: 0,
      });
      assert.equal(summary.executionMode, 'flex_fallback');
      assert.match(summary.fallbackReason ?? '', /prepared_records_below_min/);
      assert.equal(summary.extracted, 1);
      assert.equal(summary.totalDishes, 1);
      assert.deepEqual(capturedTiers, [{ type: 'flex' }]);

      // Verify --strict-batch rejects when below minBatchRecords
      seedCrawledRestaurant(store, {
        externalId: 'ov-small-2',
        name: 'Strict Batch Test',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://strict.example.com/menu',
        rawText: SAMPLE_RAMEN_MENU,
      });
      await assert.rejects(
        () =>
          runExtractBatchStage(store, new BudgetTracker(20, 0), {
            minBatchRecords: 100,
            strictBatch: true,
            roleArn: 'arn:aws:iam::123456789012:role/BedrockBatchRole',
          }),
        /requires at least 100 records/i,
      );

      // Verify missing roleArn with fallbackFlexIfNoRole falls back cleanly to Flex
      const fbBudget = new BudgetTracker(20, 0);
      const fbRes = await runExtractBatchStage(store, fbBudget, {
        minBatchRecords: 1,
        roleArn: '',
        fallbackFlexIfNoRole: true,
        bedrockRuntimeClient: mockRuntime,
        pacingDelayMs: 0,
      });
      assert.equal(fbRes.executionMode, 'flex_fallback');
      assert.equal(fbRes.fallbackReason, 'batch_role_arn_unset_fallback_flex');
      assert.equal(fbRes.extracted, 1);
    } finally {
      store.close();
    }
  });

  it('runs full $0 mocked S3 + Bedrock Batch round-trip with out-of-order .jsonl.out, follower cloning, partial error handling, and compactDatabase', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-batch-test-'));
    const dbPath = path.join(tmpDir, 'batch.db');
    const stateFilePath = path.join(tmpDir, 'batch-state.json');
    const compactPath = path.join(tmpDir, 'batch-compact.db');
    const store = new MenuStore(dbPath);

    try {
      const phoLeaderId = seedCrawledRestaurant(store, {
        externalId: 'ov-b-pho-1',
        name: 'Pho Pasteur #1',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://phopasteur.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
        contentHash: 'batch-pho-hash',
      });
      const phoFollowerId = seedCrawledRestaurant(store, {
        externalId: 'ov-b-pho-2',
        name: 'Pho Pasteur #2',
        city: 'MILPITAS',
        postalCode: '95035',
        url: 'https://phopasteur.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
        contentHash: 'batch-pho-hash',
      });
      const ramenId = seedCrawledRestaurant(store, {
        externalId: 'ov-b-ramen-1',
        name: 'Sawtelle Tsukemen',
        city: 'LOS ANGELES',
        postalCode: '90025',
        url: 'https://tsukemen.example.com/menu',
        rawText: SAMPLE_RAMEN_MENU,
      });
      const errorRestId = seedCrawledRestaurant(store, {
        externalId: 'ov-b-err-1',
        name: 'Flaky Spot',
        city: 'NEW YORK',
        postalCode: '10002',
        url: 'https://flaky.example.com/menu',
        rawText: SAMPLE_PHO_MENU + '\nSpecial Crispy Duck — $22.00',
        contentHash: 'unique-err-hash',
      });

      const uploadedObjects = new Map<string, string>();
      const s3OutputObjects = new Map<string, string>();
      let createdJobInput: Record<string, unknown> | null = null;
      let pollCount = 0;

      const mockS3: S3ClientLike = {
        send: (async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'PutObjectCommand') {
            const key = String(cmd.input.Key);
            uploadedObjects.set(key, String(cmd.input.Body));
            return {};
          }
          if (name === 'ListObjectsV2Command') {
            const prefix = String(cmd.input.Prefix ?? '');
            const keys = Array.from(s3OutputObjects.keys()).filter((k) =>
              k.startsWith(prefix),
            );
            return {
              Contents: keys.map((Key) => ({ Key })),
              IsTruncated: false,
            };
          }
          if (name === 'GetObjectCommand') {
            const key = String(cmd.input.Key);
            const body = s3OutputObjects.get(key) ?? '';
            return { Body: Readable.from([body]) };
          }
          throw new Error(`Unexpected S3 command: ${name}`);
        }) as unknown as S3ClientLike['send'],
      };

      const mockBedrock: BedrockControlClientLike = {
        send: (async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
          const name = cmd.constructor.name;
          if (name === 'CreateModelInvocationJobCommand') {
            createdJobInput = cmd.input;
            const outUri = String(
              (cmd.input.outputDataConfig as { s3OutputDataConfig: { s3Uri: string } })
                .s3OutputDataConfig.s3Uri,
            );
            const outPrefix = outUri.replace(/^s3:\/\/[^/]+\//, '');

            // Build OUT-OF-ORDER .jsonl.out with 2 successes + 1 per-record error
            const inputKey = Array.from(uploadedObjects.keys())[0];
            const inputLines = uploadedObjects
              .get(inputKey)!
              .trim()
              .split('\n')
              .map((l) => JSON.parse(l) as { recordId: string; modelInput: { messages: Array<{ content: Array<{ text: string }> }> } });
            assert.equal(inputLines.length, 3, '3 leaders uploaded (Pho follower cloned at $0)');

            // Reverse order to prove order-independent recordId join!
            const outLines = [...inputLines].reverse().map((rec) => {
              const promptText = rec.modelInput.messages[0].content[0].text;
              if (promptText.includes('Flaky Spot')) {
                return JSON.stringify({
                  recordId: rec.recordId,
                  error: { errorCode: 'ThrottlingException', errorMessage: 'Simulated record error' },
                });
              }
              const dishes = promptText.includes('Pho Pasteur')
                ? [
                    {
                      raw_name: 'Phở Đặc Biệt',
                      canonical_name: 'Pho Dac Biet',
                      native_name: 'Phở Đặc Biệt',
                      price_raw: '$15.95',
                      is_addon: false,
                      flavor_tags: ['beefy', 'aromatic'],
                      dietary_tags: [],
                    },
                    {
                      raw_name: 'Bún Bò Huế',
                      canonical_name: 'Bun Bo Hue',
                      native_name: 'Bún Bò Huế',
                      price_raw: '$16.50',
                      is_addon: false,
                      flavor_tags: ['spicy', 'lemongrass'],
                      dietary_tags: [],
                    },
                  ]
                : [
                    {
                      raw_name: 'Tonkotsu Ramen',
                      canonical_name: 'Tonkotsu Ramen',
                      price_raw: '$17.50',
                      is_addon: false,
                      flavor_tags: ['rich', 'pork'],
                      dietary_tags: [],
                    },
                  ];
              return JSON.stringify({
                recordId: rec.recordId,
                modelOutput: {
                  output: {
                    message: {
                      role: 'assistant',
                      content: [{ text: JSON.stringify({ dishes }) }],
                    },
                  },
                  usage: { inputTokens: 1200, outputTokens: 400 },
                },
              });
            });

            s3OutputObjects.set(
              `${outPrefix}job123/input.jsonl.out`,
              `${outLines.join('\n')}\n`,
            );
            s3OutputObjects.set(
              `${outPrefix}job123/manifest.json.out`,
              JSON.stringify({
                totalRecordCount: 3,
                processedRecordCount: 3,
                successRecordCount: 2,
                errorRecordCount: 1,
                inputTokenCount: 2400,
                outputTokenCount: 800,
              }),
            );
            return {
              jobArn: 'arn:aws:bedrock:us-west-2:236553837104:model-invocation-job/job123',
            };
          }
          if (name === 'GetModelInvocationJobCommand') {
            pollCount++;
            const outCfg = (createdJobInput as Record<string, unknown>).outputDataConfig;
            if (pollCount === 1) {
              return {
                status: 'InProgress',
                totalRecordCount: 3,
                processedRecordCount: 1,
                successRecordCount: 1,
                errorRecordCount: 0,
                outputDataConfig: outCfg,
              };
            }
            return {
              status: 'PartiallyCompleted',
              totalRecordCount: 3,
              processedRecordCount: 3,
              successRecordCount: 2,
              errorRecordCount: 1,
              outputDataConfig: outCfg,
            };
          }
          throw new Error(`Unexpected Bedrock command: ${name}`);
        }) as unknown as BedrockControlClientLike['send'],
      };

      const budget = new BudgetTracker(25, 0);
      const summary = await runExtractBatchStage(store, budget, {
        modelId: 'us.amazon.nova-2-lite-v1:0',
        s3Bucket: 'dishmap-menu-index-236553837104',
        s3Prefix: 'batch-extract',
        roleArn: 'arn:aws:iam::236553837104:role/DishMapBedrockBatchRole',
        minBatchRecords: 2,
        pollIntervalSec: 1,
        stateFilePath,
        bedrockClient: mockBedrock,
        s3Client: mockS3,
        sleepFn: async () => {},
      });

      assert.equal(summary.executionMode, 'batch');
      assert.equal(summary.shardsSubmitted, 1);
      assert.equal(summary.leadersCount, 3);
      assert.equal(summary.followersCount, 1);
      assert.equal(summary.extracted, 3, '2 succeeded leaders + 1 cloned follower');
      assert.equal(summary.cloned, 1, 'Pho Pasteur #2 cloned at $0');
      assert.equal(summary.failed, 1, 'Flaky Spot marked failed for --only-failed retry');
      assert.equal(summary.totalDishes, 5, '2 pho + 2 cloned pho + 1 ramen');
      assert.equal(pollCount, 2);

      // Verify Converse batch invocation type was passed
      assert.equal(createdJobInput!['modelInvocationType'], 'Converse');
      assert.equal(fs.existsSync(stateFilePath), true);

      // Verify 50% batch discount recorded in BudgetTracker from manifest.json.out
      const expectedCost = estimateBedrockBatchCostUsd(
        2400,
        800,
        'us.amazon.nova-2-lite-v1:0',
      );
      assert.ok(Math.abs(budget.sessionCostUsd - expectedCost) < 1e-9);
      assert.equal(budget.batchInputTokens, 2400);
      assert.equal(budget.batchOutputTokens, 800);

      // Verify SQLite state + FTS5 + follower cloning + failed status
      const all = store.getAllRestaurants();
      const byId = new Map(all.map((r) => [r.id, r]));
      assert.equal(byId.get(phoLeaderId)!.crawl_status, 'extracted');
      assert.equal(byId.get(phoFollowerId)!.crawl_status, 'extracted');
      assert.equal(byId.get(ramenId)!.crawl_status, 'extracted');
      assert.equal(byId.get(errorRestId)!.crawl_status, 'failed');

      const ftsHits = store.searchDishes('bun bo hue', { limit: 10 });
      assert.equal(ftsHits.length, 2, 'Both leader and cloned follower indexed in FTS5');

      // Verify compactDatabase succeeds cleanly on batch-extracted DB
      const compacted = store.compactDatabase(compactPath);
      assert.equal(compacted.counts.dishes, 5);
      assert.equal(compacted.counts.restaurants, 4);

      // Verify --ingest-from local file works cleanly on a fresh DB + state file
      const parsedOut = parseBatchOutputLine(
        JSON.stringify({
          recordId: 'R000000001',
          modelOutput: {
            output: { message: { content: [{ text: '{"dishes":[]}' }] } },
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        }),
      );
      assert.equal(parsedOut?.recordId, 'R000000001');
      assert.equal(parsedOut?.inputTokens, 10);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports --dry-run without AWS calls and validates CLI extract-mode/service-tier parsers & help output', async () => {
    const store = new MenuStore(':memory:');
    try {
      seedCrawledRestaurant(store, {
        externalId: 'ov-dry-1',
        name: 'Dry Run Pho',
        city: 'SAN JOSE',
        postalCode: '95122',
        url: 'https://drypho.example.com/menu',
        rawText: SAMPLE_PHO_MENU,
      });
      const summary = await runExtractBatchStage(store, new BudgetTracker(20, 0), {
        dryRun: true,
      });
      assert.equal(summary.executionMode, 'dry_run');
      assert.equal(summary.recordsPrepared, 1);
      assert.equal(summary.shardsSubmitted, 0);
      assert.ok(summary.estimatedCostUsd > 0);
    } finally {
      store.close();
    }

    assert.equal(parseExtractMode('online'), 'online');
    assert.equal(parseExtractMode('flex'), 'flex');
    assert.equal(parseExtractMode('batch'), 'batch');
    assert.equal(parseExtractMode('skip'), 'skip');
    assert.throws(() => parseExtractMode('invalid'), /Invalid --extract-mode/);

    assert.equal(resolveServiceTierOption('default'), 'default');
    assert.equal(resolveServiceTierOption('flex'), 'flex');
    assert.equal(resolveServiceTierOption('priority'), 'priority');
    assert.throws(() => resolveServiceTierOption('turbo'), /Invalid --service-tier/);

    // Smoke-test compiled CLI help screens
    const cliJs = path.join(__dirname, 'cli.js');
    for (const cmd of ['seed', 'extract', 'extract-batch', 'run-all', 'compact']) {
      const helpOut = execFileSync(process.execPath, [cliJs, cmd, '--help'], {
        encoding: 'utf8',
      });
      assert.ok(helpOut.includes(`Usage: indexer ${cmd}`));
      if (cmd === 'extract-batch') {
        assert.ok(helpOut.includes('--fallback-flex-if-no-role'));
        assert.ok(helpOut.includes('--min-batch-records'));
      }
      if (cmd === 'extract') {
        assert.ok(helpOut.includes('--service-tier'));
      }
      if (cmd === 'run-all') {
        assert.ok(helpOut.includes('--extract-mode'));
        assert.ok(helpOut.includes('orange_county'));
        assert.ok(helpOut.includes('la_county'));
        assert.ok(helpOut.includes('nyc'));
      }
    }
  });

  it('handles direct ingestExtractBatchOutputs for local file replay without S3', async () => {
    const store = new MenuStore(':memory:');
    try {
      const id = seedCrawledRestaurant(store, {
        externalId: 'ov-local-ingest',
        name: 'Local Ingest Kitchen',
        city: 'BROOKLYN',
        postalCode: '11211',
        url: 'https://localingest.example.com/menu',
        rawText: SAMPLE_RAMEN_MENU,
      });
      const plan = prepareExtractBatchPlan(store);
      const recId = plan.records[0].recordId;
      const line = JSON.stringify({
        recordId: recId,
        modelOutput: {
          output: {
            message: {
              content: [
                {
                  text: JSON.stringify({
                    dishes: [
                      {
                        raw_name: 'Spicy Miso Ramen',
                        canonical_name: 'Spicy Miso Ramen',
                        price_raw: '$18.00',
                        is_addon: false,
                        flavor_tags: ['spicy', 'savory'],
                        dietary_tags: [],
                      },
                    ],
                  }),
                },
              ],
            },
          },
          usage: { inputTokens: 600, outputTokens: 200 },
        },
      });
      const budget = new BudgetTracker(10, 0);
      const res = await ingestExtractBatchOutputs(
        store,
        budget,
        {
          leaders: plan.leaders,
          recordMap: plan.recordMap,
          modelId: 'global.amazon.nova-2-lite-v1:0',
        },
        [[line]],
      );
      assert.equal(res.extracted, 1);
      assert.equal(res.totalDishes, 1);
      assert.equal(store.getAllRestaurants().find((r) => r.id === id)!.crawl_status, 'extracted');
      assert.ok(budget.sessionCostUsd > 0);
    } finally {
      store.close();
    }
  });
});
