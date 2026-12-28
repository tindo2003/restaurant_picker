import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { config } from '../config.js';
import type { BudgetTracker } from '../utils/budget.js';
import { sha256 } from '../utils/text.js';

const execFileAsync = promisify(execFile);

export interface VisionOcrResult {
  transcript: string;
  pagesProcessed: number;
  fromCache: boolean;
}

let sharedClient: BedrockRuntimeClient | null = null;
function getBedrockClient(): BedrockRuntimeClient {
  if (!sharedClient) {
    sharedClient = new BedrockRuntimeClient({ region: config.awsRegion });
  }
  return sharedClient;
}

export function closeVisionOcrClient(): void {
  if (sharedClient) {
    sharedClient.destroy();
    sharedClient = null;
  }
}

async function ocrSingleImageBuffer(
  imageBytes: Buffer,
  format: 'jpeg' | 'png' | 'webp',
  budget: BudgetTracker,
): Promise<string> {
  budget.assertWithinBudget();
  const client = getBedrockClient();

  const prompt = [
    'Transcribe ALL food and drink menu items visible in this menu image faithfully and completely.',
    'Rules:',
    '- Preserve exact dish names in both English AND original native script (Vietnamese diacritics, Chinese/Japanese/Korean characters, etc.).',
    '- Preserve section headers (e.g., Appetizers, Noodle Soups, Rice Plates, Desserts).',
    '- Preserve exact dish descriptions, sizes/variants (Small/Large, protein choices), and prices.',
    '- Output clean plain text, one dish per line where possible. Do not add commentary or skip items.',
  ].join('\n');

  const cmd = new ConverseCommand({
    modelId: config.bedrockModelId,
    messages: [
      {
        role: 'user',
        content: [
          {
            image: {
              format,
              source: { bytes: new Uint8Array(imageBytes) },
            },
          },
          { text: prompt },
        ],
      },
    ],
    inferenceConfig: {
      maxTokens: 3200,
      temperature: 0,
    },
  });

  const execute = () =>
    client.send(cmd, {
      abortSignal: AbortSignal.timeout(config.bedrockTimeoutMs),
    });

  let response;
  try {
    response = await execute();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/throttl|too many requests|429/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 1200 + Math.random() * 600));
      response = await execute();
    } else {
      throw err;
    }
  }

  budget.recordUsage(
    response.usage?.inputTokens ?? 0,
    response.usage?.outputTokens ?? 0,
  );

  return (response.output?.message?.content ?? [])
    .map((b) => ('text' in b && b.text ? b.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Splits a PDF into JPEG pages using poppler's pdftoppm and returns page paths
 * capped at remainingPageBudget.
 */
async function renderPdfToJpegPages(
  pdfPath: string,
  outDir: string,
  maxPages: number,
  dpi = 140,
): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const prefix = path.join(outDir, 'page');

  // Clear stale page files if re-rendering
  for (const f of fs.readdirSync(outDir)) {
    if (f.startsWith('page-') && f.endsWith('.jpg')) {
      fs.unlinkSync(path.join(outDir, f));
    }
  }

  await execFileAsync(
    'pdftoppm',
    ['-jpeg', '-r', String(dpi), '-f', '1', '-l', String(maxPages), pdfPath, prefix],
    { timeout: 60_000 },
  );

  return fs
    .readdirSync(outDir)
    .filter((f) => f.startsWith('page-') && f.endsWith('.jpg'))
    .sort()
    .map((f) => path.join(outDir, f));
}

function safeRemovePath(targetPath: string): void {
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

export async function ocrPdfFile(
  restaurantId: number,
  pdfPath: string,
  remainingPageBudget: number,
  budget: BudgetTracker,
  options: { keepMedia?: boolean } = {},
): Promise<VisionOcrResult> {
  if (remainingPageBudget <= 0) {
    return { transcript: '', pagesProcessed: 0, fromCache: false };
  }

  const keepMedia = options.keepMedia ?? config.keepMediaCache;
  const pdfBytes = fs.readFileSync(pdfPath);
  const hash = sha256(pdfBytes.toString('base64'));
  const cacheTxt = path.join(
    config.cacheDir,
    `r-${restaurantId}`,
    `ocr-pdf-${hash.slice(0, 16)}.txt`,
  );

  if (fs.existsSync(cacheTxt)) {
    if (!keepMedia) safeRemovePath(pdfPath);
    const cached = fs.readFileSync(cacheTxt, 'utf8');
    return {
      transcript: cached,
      pagesProcessed: Math.max(1, (cached.match(/--- PAGE \d+ ---/g) ?? []).length),
      fromCache: true,
    };
  }

  const pagesDir = path.join(
    config.cacheDir,
    `r-${restaurantId}`,
    `pages-${hash.slice(0, 12)}`,
  );

  try {
    let pageFiles: string[];
    try {
      pageFiles = await renderPdfToJpegPages(
        pdfPath,
        pagesDir,
        remainingPageBudget,
        140,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new Error(
          'pdftoppm not found on PATH (install poppler-utils to enable scanned PDF OCR)',
        );
      }
      throw err;
    }

    // If any page exceeds Bedrock's 4.2MB inline cap, re-render at 95 DPI
    if (
      pageFiles.some(
        (f) => fs.statSync(f).size > config.bedrockInlineMediaCapBytes,
      )
    ) {
      pageFiles = await renderPdfToJpegPages(
        pdfPath,
        pagesDir,
        remainingPageBudget,
        95,
      );
    }

    const transcripts: string[] = [];
    let pagesProcessed = 0;

    for (let i = 0; i < pageFiles.length; i++) {
      const imgPath = pageFiles[i];
      const imgBytes = fs.readFileSync(imgPath);
      if (imgBytes.length > config.bedrockInlineMediaCapBytes) {
        continue;
      }
      const text = await ocrSingleImageBuffer(imgBytes, 'jpeg', budget);
      pagesProcessed++;
      if (text) {
        transcripts.push(`--- PAGE ${i + 1} ---\n${text}`);
      }
    }

    const joined = transcripts.join('\n\n').trim();
    if (joined) {
      fs.mkdirSync(path.dirname(cacheTxt), { recursive: true });
      fs.writeFileSync(cacheTxt, joined, 'utf8');
    }

    return { transcript: joined, pagesProcessed, fromCache: false };
  } finally {
    // Always delete temporary rendered page JPEGs after OCR finishes
    safeRemovePath(pagesDir);
    if (!keepMedia) {
      safeRemovePath(pdfPath);
    }
  }
}

export async function ocrImageFile(
  restaurantId: number,
  imagePath: string,
  format: 'jpeg' | 'png' | 'webp',
  budget: BudgetTracker,
  options: { keepMedia?: boolean } = {},
): Promise<VisionOcrResult> {
  const keepMedia = options.keepMedia ?? config.keepMediaCache;
  try {
    const bytes = fs.readFileSync(imagePath);
    if (
      bytes.length < config.minMenuImageBytes ||
      bytes.length > config.bedrockInlineMediaCapBytes
    ) {
      return { transcript: '', pagesProcessed: 0, fromCache: false };
    }

    const hash = sha256(bytes.toString('base64'));
    const cacheTxt = path.join(
      config.cacheDir,
      `r-${restaurantId}`,
      `ocr-img-${hash.slice(0, 16)}.txt`,
    );

    if (fs.existsSync(cacheTxt)) {
      return {
        transcript: fs.readFileSync(cacheTxt, 'utf8'),
        pagesProcessed: 1,
        fromCache: true,
      };
    }

    const text = await ocrSingleImageBuffer(bytes, format, budget);
    if (text) {
      fs.mkdirSync(path.dirname(cacheTxt), { recursive: true });
      fs.writeFileSync(cacheTxt, text, 'utf8');
    }
    return { transcript: text, pagesProcessed: 1, fromCache: false };
  } finally {
    if (!keepMedia) {
      safeRemovePath(imagePath);
    }
  }
}
