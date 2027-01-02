import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HF_MODEL_REVISION,
  HF_MODELS_BASE,
  LANGUAGE_PACKS,
  packById,
  packByLidLang,
} from '../src/voice/languagePacks.ts';
import { gunzipIfNeeded } from '../src/voice/modelCache.ts';
import {
  EOU_DEBOUNCE_MS,
  EOU_RESUME_GRACE_MS,
  cleanTranscript,
  joinWords,
  pickFinalTranscript,
  shouldCancelEouStop,
} from '../src/voice/types.ts';

describe('language pack mapping', () => {
  it('pins Hugging Face URLs to a commit revision', () => {
    assert.match(HF_MODEL_REVISION, /^[0-9a-f]{40}$/);
    assert.equal(
      HF_MODELS_BASE,
      `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${HF_MODEL_REVISION}/models`,
    );
    for (const pack of LANGUAGE_PACKS) {
      assert.equal(pack.gzipUrl, `${HF_MODELS_BASE}/${pack.packFile}.gz`);
    }
  });

  it('uses tinyasr language codes rather than pack filenames', () => {
    assert.equal(packById('en').asrLang, 'en');
    assert.equal(packById('en').packFile, 'en-ru-uk.tzf');
    assert.equal(packById('zh').asrLang, 'zh-Hans');
    assert.equal(packById('es').asrLang, 'es');
    assert.equal(packById('es').packFile, 'en-es-it-pt.tzf');
    assert.equal(packById('th').asrLang, 'th');
    assert.equal(packById('th').packFile, 'th-lo.tzf');
    assert.equal(packByLidLang('zh-Hans')?.id, 'zh');
    assert.equal(packByLidLang('vi')?.id, 'vi');
  });
});

describe('transcript formatting', () => {
  it('joins words and respects the join flag', () => {
    assert.equal(
      joinWords([
        { text: 'bún', start: 0, end: 0.2 },
        { text: 'bò', start: 0.2, end: 0.4 },
        { text: 'huế', start: 0.4, end: 0.7 },
      ]),
      'bún bò huế',
    );
    assert.equal(
      joinWords([
        { text: 'khao', start: 0, end: 0.2 },
        { text: 'soi', start: 0.2, end: 0.4, join: true },
      ]),
      'khaosoi',
    );
  });

  it('strips trailing sentence punctuation before search', () => {
    assert.equal(cleanTranscript('súp cua.'), 'súp cua');
    assert.equal(cleanTranscript('khao soi?'), 'khao soi');
    assert.equal(cleanTranscript('小笼包。'), '小笼包');
    assert.equal(cleanTranscript('birria tacos...'), 'birria tacos');
  });

  it('uses the live transcript and falls back only when it is empty', () => {
    assert.equal(pickFinalTranscript('She had Jaduxu and Greasy washwater all year.', ''), 'She had Jaduxu and Greasy washwater all year');
    assert.equal(pickFinalTranscript('', 'bún bò huế.'), 'bún bò huế');
    assert.equal(pickFinalTranscript('   ', ''), '');
  });
});

describe('silence-stop debounce', () => {
  it('keeps the end-of-turn wait configurable and long enough for a mid-sentence pause', () => {
    assert.equal(EOU_DEBOUNCE_MS, 1000);
    assert.ok(EOU_DEBOUNCE_MS > 800);
    assert.equal(EOU_RESUME_GRACE_MS, 400);
  });

  it('cancels a pending silence stop only after the closing update grace period', () => {
    assert.equal(shouldCancelEouStop(1000, 1240), false);
    assert.equal(shouldCancelEouStop(1000, 1800), true);
  });
});

describe('gzip guard', () => {
  it('leaves already-decompressed bytes unchanged', async () => {
    const raw = new Uint8Array([1, 2, 3, 4]).buffer;
    const out = await gunzipIfNeeded(raw);
    assert.deepEqual(new Uint8Array(out), new Uint8Array([1, 2, 3, 4]));
  });
});
