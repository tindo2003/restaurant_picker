export const VOICE_LANG_STORAGE_KEY = 'dishmap.voice.language';
export const VOICE_FALLBACK_STORAGE_KEY = 'dishmap.voice.fallback';

/** Pin the Hugging Face revision so a later models.json bump cannot outrun the vendored wasm. */
export const HF_MODEL_REVISION = '688bb321efd4609a4ff1378647faba0a6ce4e48e';
export const HF_MODELS_BASE =
  `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${HF_MODEL_REVISION}/models`;

export type VoiceLanguageId = 'en' | 'vi' | 'zh' | 'th' | 'es' | 'ja' | 'ko';
export type VoicePickerValue = VoiceLanguageId | 'auto';

export interface LanguagePack {
  id: VoiceLanguageId;
  label: string;
  shortLabel: string;
  /** tinyasr language code passed to session/file recognition. */
  asrLang: string;
  /** tinylid candidate / detected code. */
  lidLang: string;
  packFile: string;
  gzipUrl: string;
  approxMb: number;
}

export const LANGUAGE_PACKS: readonly LanguagePack[] = [
  {
    id: 'en',
    label: 'English',
    shortLabel: 'EN',
    asrLang: 'en',
    lidLang: 'en',
    packFile: 'en-ru-uk.tzf',
    gzipUrl: `${HF_MODELS_BASE}/en-ru-uk.tzf.gz`,
    approxMb: 33.4,
  },
  {
    id: 'vi',
    label: 'Vietnamese',
    shortLabel: 'VI',
    asrLang: 'vi',
    lidLang: 'vi',
    packFile: 'vi.tzf',
    gzipUrl: `${HF_MODELS_BASE}/vi.tzf.gz`,
    approxMb: 36.8,
  },
  {
    id: 'zh',
    label: 'Chinese',
    shortLabel: 'ZH',
    asrLang: 'zh-Hans',
    lidLang: 'zh',
    packFile: 'zh.tzf',
    gzipUrl: `${HF_MODELS_BASE}/zh.tzf.gz`,
    approxMb: 37.2,
  },
  {
    id: 'th',
    label: 'Thai',
    shortLabel: 'TH',
    asrLang: 'th',
    lidLang: 'th',
    packFile: 'th-lo.tzf',
    gzipUrl: `${HF_MODELS_BASE}/th-lo.tzf.gz`,
    approxMb: 36.8,
  },
  {
    id: 'es',
    label: 'Spanish',
    shortLabel: 'ES',
    asrLang: 'es',
    lidLang: 'es',
    packFile: 'en-es-it-pt.tzf',
    gzipUrl: `${HF_MODELS_BASE}/en-es-it-pt.tzf.gz`,
    approxMb: 32.2,
  },
  {
    id: 'ja',
    label: 'Japanese',
    shortLabel: 'JA',
    asrLang: 'ja',
    lidLang: 'ja',
    packFile: 'ja.tzf',
    gzipUrl: `${HF_MODELS_BASE}/ja.tzf.gz`,
    approxMb: 38.8,
  },
  {
    id: 'ko',
    label: 'Korean',
    shortLabel: 'KO',
    asrLang: 'ko',
    lidLang: 'ko',
    packFile: 'ko.tzf',
    gzipUrl: `${HF_MODELS_BASE}/ko.tzf.gz`,
    approxMb: 37.8,
  },
];

export const DEFAULT_LANGUAGE: VoiceLanguageId = 'en';

export const VAD_GZIP_URL = `${HF_MODELS_BASE}/silero_vad.onnx.gz`;
export const LID_GZIP_URL = `${HF_MODELS_BASE}/tinylid.bin.gz`;
export const VAD_APPROX_BYTES = 1_936_861;
export const LID_APPROX_BYTES = 3_878_012;

export const LID_CANDIDATES = LANGUAGE_PACKS.map((p) => p.lidLang).join(',');

/** INTEGRATION.md / web demo: surer as more speech is heard. */
export const LID_AT: ReadonlyArray<readonly [number, number]> = [
  [1, 0.85],
  [2, 0.75],
  [5, 0.6],
  [10, 0.6],
  [20, 0.6],
];
export const LID_MOVE = 0.4;

export function packById(id: VoiceLanguageId): LanguagePack {
  const pack = LANGUAGE_PACKS.find((p) => p.id === id);
  if (!pack) return LANGUAGE_PACKS[0];
  return pack;
}

export function packByLidLang(lidLang: string): LanguagePack | null {
  const base = lidLang.split('-')[0]?.toLowerCase() ?? '';
  return LANGUAGE_PACKS.find((p) => p.lidLang === base || p.asrLang === lidLang) ?? null;
}

export function isVoiceLanguageId(value: string): value is VoiceLanguageId {
  return LANGUAGE_PACKS.some((p) => p.id === value);
}

export function isVoicePickerValue(value: string): value is VoicePickerValue {
  return value === 'auto' || isVoiceLanguageId(value);
}

export function readStoredPicker(): VoicePickerValue {
  try {
    const raw = window.localStorage.getItem(VOICE_LANG_STORAGE_KEY);
    if (raw && isVoicePickerValue(raw)) return raw;
  } catch {
    // ignore
  }
  return DEFAULT_LANGUAGE;
}

export function writeStoredPicker(value: VoicePickerValue): void {
  try {
    window.localStorage.setItem(VOICE_LANG_STORAGE_KEY, value);
  } catch {
    // ignore
  }
}

export function readFallbackLanguage(): VoiceLanguageId {
  try {
    const raw = window.localStorage.getItem(VOICE_FALLBACK_STORAGE_KEY);
    if (raw && isVoiceLanguageId(raw)) return raw;
  } catch {
    // ignore
  }
  return DEFAULT_LANGUAGE;
}

export function writeFallbackLanguage(value: VoiceLanguageId): void {
  try {
    window.localStorage.setItem(VOICE_FALLBACK_STORAGE_KEY, value);
  } catch {
    // ignore
  }
}
