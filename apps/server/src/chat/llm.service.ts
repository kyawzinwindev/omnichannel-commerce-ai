import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatGroq } from '@langchain/groq';
import { RunnableLambda } from '@langchain/core/runnables';
import { Groq } from 'groq-sdk';

export const GROQ_INTENT_MODEL = 'openai/gpt-oss-20b';
export const GROQ_RESPONSE_MODEL = 'openai/gpt-oss-120b';

const NON_CHAT_MODEL_PATTERN =
  /(whisper|tts|playai|orpheus|guard|safeguard|embed|embedding|moderation|audio|speech|vision-preview)/i;

/** Filters out audio, speech, moderation/guard, embedding, and inactive Groq models. */
export function isActiveChatModel(model: { id?: string; active?: boolean }): boolean {
  if (!model?.id || typeof model.id !== 'string') return false;
  if (model.active === false) return false;
  return !NON_CHAT_MODEL_PATTERN.test(model.id);
}

/** Ranks discovered chat models so gpt-oss, llama, and qwen families are tried first. */
export function scoreChatModel(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (lower.includes('gpt-oss')) return 100;
  if (lower.includes('llama-3.3') || lower.includes('llama-4')) return 95;
  if (lower.includes('qwen')) return 90;
  if (lower.includes('llama')) return 85;
  return 50;
}

/** True for 429 rate-limit/TPM errors and 400/404 deprecated or unsupported model errors. */
export function isFallbackEligibleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as Record<string, any>;
  const status =
    anyErr.status ?? anyErr.statusCode ?? anyErr.response?.status ?? anyErr.cause?.status;
  if (status === 429 || status === 404 || status === 400) return true;

  const text = `${anyErr.message ?? ''} ${anyErr.code ?? ''} ${anyErr.error?.code ?? ''}`.toLowerCase();
  return (
    /\b(429|404|400)\b/.test(text) ||
    text.includes('rate_limit') ||
    text.includes('rate limit') ||
    text.includes('tokens per minute') ||
    text.includes('decommissioned') ||
    text.includes('model_not_found') ||
    text.includes('does not exist') ||
    text.includes('json_validate_failed')
  );
}

@Injectable()
export class LlmService implements OnModuleInit {
  private readonly logger = new Logger(LlmService.name);
  private readonly apiKey: string;
  private readonly configuredFallbacks: string[];
  private readonly groqClient: Groq;
  private activeChatModels: string[] = [];
  private discoveryAttempted = false;
  private discoveryPromise: Promise<string[]> | null = null;
  private readonly clientCache = new Map<string, { invoke: (input: any) => Promise<any> }>();
  private readonly intentRunnable: RunnableLambda<any, any>;
  private readonly responseRunnable: RunnableLambda<any, any>;

  constructor(private readonly configService: ConfigService) {
    this.apiKey = this.configService.get<string>('groq.apiKey') || process.env.GROQ_API_KEY || '';

    if (!this.apiKey) {
      this.logger.warn('GROQ_API_KEY is not set; LLM calls will fail.');
    }

    const rawFallbacks =
      this.configService.get<string>('groq.fallbackModels') ??
      process.env.GROQ_FALLBACK_MODELS ??
      '';
    this.configuredFallbacks = rawFallbacks
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);

    this.groqClient = new Groq({
      apiKey: this.apiKey || 'missing_groq_key',
      maxRetries: 0,
    });

    this.logger.log(
      `Initializing Groq LLM Service: Intent [${GROQ_INTENT_MODEL}], Response [${GROQ_RESPONSE_MODEL}]`,
    );

    this.intentRunnable = new RunnableLambda({
      func: (input: any) => this.invokeWithFallback(GROQ_INTENT_MODEL, 'intent', input),
    });
    this.responseRunnable = new RunnableLambda({
      func: (input: any) => this.invokeWithFallback(GROQ_RESPONSE_MODEL, 'response', input),
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.apiKey) return;
    await this.discoverModels();
  }

  /** Queries `groq.models.list()` and caches active chat-capable models in memory. */
  async discoverModels(): Promise<string[]> {
    if (this.discoveryPromise) return this.discoveryPromise;

    this.discoveryPromise = (async () => {
      this.discoveryAttempted = true;
      try {
        const res = await this.groqClient.models.list();
        const list = Array.isArray(res?.data) ? res.data : [];
        const chatModels = list
          .filter((m) => isActiveChatModel(m as { id?: string; active?: boolean }))
          .map((m) => m.id)
          .sort((a, b) => scoreChatModel(b) - scoreChatModel(a) || a.localeCompare(b));

        this.activeChatModels = Array.from(new Set(chatModels));
        this.logger.log(
          `[LLM] Cached ${this.activeChatModels.length} active Groq chat models for fallback.`,
        );
        return this.activeChatModels;
      } catch (err) {
        this.logger.warn(
          `[LLM] Could not fetch active model list from Groq (${(err as Error).message}); using configured models.`,
        );
        return this.activeChatModels;
      } finally {
        this.discoveryPromise = null;
      }
    })();

    return this.discoveryPromise;
  }

  /**
   * Builds the ordered model execution chain:
   * 1) Primary model -> 2) Configured GROQ_FALLBACK_MODELS in active list -> 3) Remaining active chat models.
   */
  buildExecutionChain(primaryModel: string): string[] {
    const activeSet = new Set(this.activeChatModels);
    const hasDiscovered = activeSet.size > 0;

    const validOverrides = hasDiscovered
      ? this.configuredFallbacks.filter((m) => activeSet.has(m))
      : this.configuredFallbacks;

    const chain: string[] = [];
    const push = (id: string) => {
      if (id && !chain.includes(id)) chain.push(id);
    };

    push(primaryModel);
    for (const m of validOverrides) push(m);
    for (const m of this.activeChatModels) push(m);

    return chain;
  }

  /** Creates or returns a cached ChatGroq runnable (`maxRetries: 0` for instant failover). */
  protected createModelClient(
    modelName: string,
    role: 'intent' | 'response',
  ): { invoke: (input: any) => Promise<any> } {
    const cacheKey = `${role}:${modelName}`;
    const existing = this.clientCache.get(cacheKey);
    if (existing) return existing;

    const base = new ChatGroq({
      apiKey: this.apiKey || 'missing_groq_key',
      model: modelName,
      temperature: role === 'intent' ? 0.1 : 0.3,
      maxTokens: 2048,
      maxRetries: 0,
    });

    const client = role === 'intent' ? base.bind({ response_format: { type: 'json_object' } }) : base;
    this.clientCache.set(cacheKey, client);
    return client;
  }

  private async invokeWithFallback(
    primaryModel: string,
    role: 'intent' | 'response',
    input: any,
  ): Promise<any> {
    if (!this.discoveryAttempted && this.apiKey) {
      await this.discoverModels();
    }

    const chain = this.buildExecutionChain(primaryModel);
    let lastError: unknown;

    for (let i = 0; i < chain.length; i++) {
      const modelName = chain[i];
      try {
        const client = this.createModelClient(modelName, role);
        return await client.invoke(input);
      } catch (err) {
        lastError = err;
        const hasNext = i < chain.length - 1;
        if (hasNext && isFallbackEligibleError(err)) {
          const nextModel = chain[i + 1];
          this.logger.warn(
            `[LLM] Model ${modelName} unavailable/rate-limited -> switching to ${nextModel}`,
          );
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  }

  getIntentModel(): RunnableLambda<any, any> {
    return this.intentRunnable;
  }

  getResponseModel(): RunnableLambda<any, any> {
    return this.responseRunnable;
  }
}
