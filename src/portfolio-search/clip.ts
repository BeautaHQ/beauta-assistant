import path from "node:path";

/**
 * The text half of CLIP: a customer's words → the 512 numbers the portfolio
 * photos are stored with (portfolio_media.embedding, made by the same model's
 * image half). pgvector can only compare numbers with numbers, so every search
 * passes through here first.
 *
 * Must be the model the photos were embedded with, or the two never meet.
 * Loaded once (~250 MB at fp32, downloaded from Hugging Face on first use);
 * after that one sentence costs a few tens of milliseconds of CPU.
 */
export const CLIP_MODEL = process.env.PORTFOLIO_CLIP_MODEL || "Xenova/clip-vit-base-patch16";
const CLIP_DTYPE = (process.env.PORTFOLIO_CLIP_DTYPE || "fp32") as "fp32" | "fp16" | "q8";
const CACHE_DIR = process.env.PORTFOLIO_CLIP_CACHE_DIR || path.join(process.cwd(), ".cache", "clip");

/** CLIP learned from photo captions; a caption-shaped query matches better. */
const captionFor = (query: string) => `a photo of nail art: ${query}`;

type TextEncoder = {
  tokenizer: (texts: string[], options: { padding: boolean; truncation: boolean }) => unknown;
  model: (inputs: unknown) => Promise<{ text_embeds: { data: Float32Array; dims: number[] } }>;
};

let encoder: Promise<TextEncoder> | null = null;

const loadEncoder = () => {
  encoder ??= (async () => {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = CACHE_DIR;
    const [tokenizer, model] = await Promise.all([
      transformers.AutoTokenizer.from_pretrained(CLIP_MODEL),
      transformers.CLIPTextModelWithProjection.from_pretrained(CLIP_MODEL, { dtype: CLIP_DTYPE }),
    ]);
    return { tokenizer, model } as unknown as TextEncoder;
  })().catch((error) => {
    // The next search tries again instead of finding the failure cached.
    encoder = null;
    throw error;
  });
  return encoder;
};

/** Unit length, so cosine (<=>) and L2 (<->) distance rank alike. */
const normalize = (data: Float32Array, offset: number, dims: number) => {
  let sum = 0;
  for (let i = 0; i < dims; i++) sum += data[offset + i] ** 2;
  const norm = Math.sqrt(sum) || 1;
  return Array.from({ length: dims }, (_, i) => data[offset + i] / norm);
};

export const embedQuery = async (query: string, options: { caption?: boolean } = {}) => {
  const { tokenizer, model } = await loadEncoder();
  const text = options.caption === false ? query : captionFor(query);
  const { text_embeds } = await model(tokenizer([text], { padding: true, truncation: true }));
  return { text, vector: normalize(text_embeds.data, 0, text_embeds.dims[1]) };
};

/** Starts the download at boot so the first customer's search does not wait for it. */
export const warmUpClip = () => loadEncoder().then(() => undefined);
