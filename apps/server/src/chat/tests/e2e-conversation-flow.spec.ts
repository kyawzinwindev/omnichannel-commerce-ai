// @nestjs/bullmq is ESM-only and irrelevant here; stub the decorator so ChatService loads under CJS Jest.
jest.mock('@nestjs/bullmq', () => ({
  InjectQueue: () => () => undefined,
}));

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { AIMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { Queue } from 'bullmq';
import { ChatService, ChatResponse } from '../chat.service';
import { IntentService } from '../intent.service';
import { LlmService } from '../llm.service';
import { ENGLISH_ONLY_INSTRUCTION } from '../language-policy';
import { NO_DEAD_END_INSTRUCTION } from '../chat-response.prompt';
import {
  VectorSearchService,
  normalizeBrandFilter,
  normalizeCategoryFilter,
  normalizeGenderFilter,
} from '../vector-search.service';
import { PrismaService } from '../../database/prisma.service';
import { OrdersService } from '../../orders/orders.service';
import { RedisService } from '../../redis/redis.service';
import { ChatStage, UserSessionState } from '../../redis/session-state';
import { LocalDbStoreProvider } from '../../products/providers/local-db-store.provider';
import { STORE_PROVIDER } from '../../products/interfaces/store-provider.interface';

/**
 * End-to-end conversation flow tests.
 *
 * What is REAL in every run:
 *   ChatService, IntentService, LocalDbStoreProvider (+ its Redis v3 product cache),
 *   RedisService session hydration, RedisChatMessageHistory + LangChain RunnableWithMessageHistory,
 *   the state machine, the variant slot-filling logic and both prompt builders.
 *
 * What is FAKE:
 *   - Redis client  -> in-memory Map (real RedisService on top of it)
 *   - Postgres      -> in-memory catalog behind a VectorSearchService double that applies the same
 *                      metadata pre-filters + normalisers as the real hybrid SQL, and ranks by token overlap
 *   - OrdersService -> records created orders
 *   - Groq          -> deterministic scripts (default), or the real models with RUN_LIVE_LLM=1 + GROQ_API_KEY.
 *
 * In mock mode every turn also asserts the exact prompts handed to the 20B classifier and the 120B
 * generator, so context retention and steering instructions are proven, not assumed. In live mode only
 * the end-state checkpoints are asserted (model wording varies run to run).
 *
 *   RUN_LIVE_LLM=1 GROQ_API_KEY=... npx jest src/chat/tests/e2e-conversation-flow.spec.ts
 */

const LIVE = process.env.RUN_LIVE_LLM === '1' && !!process.env.GROQ_API_KEY;
/** Prompt/wording level assertions that only make sense for the deterministic mock. */
const strict = (fn: () => void) => {
  if (!LIVE) fn();
};
if (LIVE) jest.setTimeout(180_000);

const TENANT = 'tenant-e2e';
const BURMESE_OR_THAI = /[\u1000-\u109F\u0E00-\u0E7F]/;

/* -------------------------------------------------------------------------- */
/*  Fake infrastructure                                                       */
/* -------------------------------------------------------------------------- */

/** Minimal ioredis surface used by RedisService / RedisChatMessageHistory. */
class FakeRedisClient {
  store = new Map<string, string>();
  lists = new Map<string, string[]>();

  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: string, ..._rest: unknown[]) {
    this.store.set(key, value);
    return 'OK';
  }
  async del(key: string) {
    const removed = this.store.delete(key) || this.lists.delete(key);
    return removed ? 1 : 0;
  }
  async rpush(key: string, ...values: string[]) {
    const list = this.lists.get(key) ?? [];
    list.push(...values);
    this.lists.set(key, list);
    return list.length;
  }
  async lrange(key: string, start: number, stop: number) {
    const list = this.lists.get(key) ?? [];
    return list.slice(start, stop === -1 ? undefined : stop + 1);
  }
  async expire() {
    return 1;
  }
  async quit() {
    return 'OK';
  }
  clear() {
    this.store.clear();
    this.lists.clear();
  }
}

interface CatalogRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  price: number;
  brand: string;
  target_gender: 'MEN' | 'WOMEN' | 'UNISEX';
  category_type: string;
  stock: number;
  colors: string[];
  sizes: string[];
  attributes: Record<string, unknown>;
}

const row = (r: Omit<CatalogRow, 'tenant_id' | 'description' | 'attributes'>): CatalogRow => ({
  ...r,
  tenant_id: TENANT,
  description: `${r.name}, available in ${r.colors.join(', ')}.`,
  attributes: {},
});

const COMMON_COLORS = ['Black', 'Olive', 'Red', 'Sand'];

/** Catalog order doubles as the tie-breaker of the fake ranker. */
const CATALOG: CatalogRow[] = [
  row({ id: 'nike-men-pants-cargo', name: "Nike Men's Cargo Pants", brand: 'Nike', target_gender: 'MEN', category_type: 'Pants', price: 68.0, stock: 30, colors: COMMON_COLORS, sizes: ['S', 'M', 'L', 'XL', 'XXL'] }),
  row({ id: 'adidas-women-pants-cargo', name: "Adidas Women's Cargo Pants", brand: 'Adidas', target_gender: 'WOMEN', category_type: 'Pants', price: 64.99, stock: 40, colors: COMMON_COLORS, sizes: ['XS', 'S', 'M', 'L', 'XL'] }),
  row({ id: 'adidas-women-pants-joggers', name: "Adidas Women's Joggers", brand: 'Adidas', target_gender: 'WOMEN', category_type: 'Pants', price: 58.99, stock: 25, colors: ['Black', 'Navy', 'Heather Grey'], sizes: ['XS', 'S', 'M', 'L', 'XL'] }),
  row({ id: 'adidas-women-pants-track', name: "Adidas Women's Track Pants", brand: 'Adidas', target_gender: 'WOMEN', category_type: 'Pants', price: 61.99, stock: 18, colors: ['Black', 'White'], sizes: ['XS', 'S', 'M', 'L', 'XL'] }),
  row({ id: 'adidas-women-hoodie-pullover', name: "Adidas Women's Pullover Hoodie", brand: 'Adidas', target_gender: 'WOMEN', category_type: 'Hoodies', price: 72.99, stock: 22, colors: ['Black', 'Sand'], sizes: ['XS', 'S', 'M', 'L', 'XL'] }),
  row({ id: 'nike-men-hoodie-pullover', name: "Nike Men's Pullover Hoodie", brand: 'Nike', target_gender: 'MEN', category_type: 'Hoodies', price: 74.99, stock: 50, colors: ['Black', 'Navy', 'Burgundy'], sizes: ['S', 'M', 'L', 'XL', 'XXL'] }),
  row({ id: 'nike-men-hoodie-fleece', name: "Nike Men's Fleece Hoodie", brand: 'Nike', target_gender: 'MEN', category_type: 'Hoodies', price: 79.99, stock: 35, colors: ['Black', 'Heather Grey'], sizes: ['S', 'M', 'L', 'XL', 'XXL'] }),
  row({ id: 'uniqlo-men-tshirt-classic', name: "Uniqlo Men's Classic Tee", brand: 'Uniqlo', target_gender: 'MEN', category_type: 'T-Shirts', price: 19.99, stock: 120, colors: ['White', 'Black', 'Navy'], sizes: ['S', 'M', 'L', 'XL', 'XXL'] }),
  row({ id: 'uniqlo-unisex-tshirt-oversized', name: 'Uniqlo Unisex Oversized Tee', brand: 'Uniqlo', target_gender: 'UNISEX', category_type: 'T-Shirts', price: 24.99, stock: 80, colors: ['White', 'Sand', 'Black'], sizes: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] }),
];

const byId = (id: string) => CATALOG.find((p) => p.id === id)!;
const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/['\u2019]s\b/g, '')
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );

interface VectorCall {
  query: string;
  limit: number;
  threshold: number;
  filters: unknown;
}

/**
 * Stand-in for the hybrid pgvector + tsvector SQL: applies the same normalised metadata
 * pre-filters (Unisex matches any gender filter) and ranks by lexical overlap.
 */
function createVectorSearchDouble(calls: VectorCall[]) {
  return {
    searchSimilarProducts: jest.fn(
      async (_tenantId: string, query: string, limit: number, threshold: number, filters?: any) => {
        calls.push({ query, limit, threshold, filters });
        const brand = normalizeBrandFilter(filters?.brand)?.toLowerCase();
        const gender = normalizeGenderFilter(filters?.targetGender);
        const category = normalizeCategoryFilter(filters?.categoryType)?.toLowerCase();
        const q = tokens(query);

        return CATALOG.map((p, index) => {
          const doc = tokens(`${p.name} ${p.category_type} ${p.brand}`);
          const score = [...q].filter((t) => doc.has(t)).length;
          return { p, index, score };
        })
          .filter(({ p }) => !brand || p.brand.toLowerCase() === brand)
          .filter(({ p }) => !gender || p.target_gender === gender || p.target_gender === 'UNISEX')
          .filter(({ p }) => !category || p.category_type.toLowerCase() === category)
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .slice(0, limit)
          .map(({ p, score }, rank) => ({
            ...p,
            similarity: 0.5 + score / 20,
            rrf_score: 1 / (60 + rank + 1),
          }));
      },
    ),
  };
}

/* -------------------------------------------------------------------------- */
/*  LLM harness: records every prompt, answers from a script (or live Groq)   */
/* -------------------------------------------------------------------------- */

const NO_ENTITIES = {
  product: null,
  brand: null,
  targetGender: null,
  categoryType: null,
  color: null,
  size: null,
  quantity: null,
  name: null,
  phone: null,
  address: null,
};

/** Shape of what the 20B classifier is scripted to return. */
const intentJson = (intent: string, entities: Partial<typeof NO_ENTITIES> = {}, reasoning = 'Scripted reasoning.') => ({
  reasoning,
  intent,
  confidence: 0.96,
  extractedEntities: { ...NO_ENTITIES, ...entities },
});

class LlmHarness {
  intentCalls: { system: string; user: string }[] = [];
  responseCalls: { system: string; user: string; history: string[] }[] = [];
  private intentQueue: object[] = [];
  private replyQueue: string[] = [];

  constructor(private readonly live?: LlmService) {}

  script(intent: object, reply: string) {
    this.intentQueue.push(intent);
    this.replyQueue.push(reply);
  }

  /** Scripted answers not yet consumed (must be 0 after each turn in mock mode). */
  get unconsumed() {
    return this.intentQueue.length + this.replyQueue.length;
  }

  getIntentModel() {
    return {
      invoke: async (messages: any[]) => {
        this.intentCalls.push({
          system: String(messages[0].content),
          user: String(messages[messages.length - 1].content),
        });
        if (this.live) return this.live.getIntentModel().invoke(messages);
        const next = this.intentQueue.shift();
        if (!next) throw new Error('Unscripted intent-model call');
        return { content: JSON.stringify(next) };
      },
    };
  }

  getResponseModel() {
    return new RunnableLambda({
      func: async (promptValue: any) => {
        const messages = promptValue.toChatMessages();
        this.responseCalls.push({
          system: String(messages[0].content),
          user: String(messages[messages.length - 1].content),
          history: messages.slice(1, -1).map((m: any) => String(m.content)),
        });
        if (this.live) return this.live.getResponseModel().invoke(promptValue);
        const reply = this.replyQueue.shift();
        if (reply === undefined) throw new Error('Unscripted response-model call');
        return new AIMessage(reply);
      },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  Test bed                                                                  */
/* -------------------------------------------------------------------------- */

interface TurnResult {
  res: ChatResponse;
  reply: string;
  session: UserSessionState;
  /** System prompt given to the 20B classifier this turn. */
  intentPrompt: string;
  /** System prompt given to the 120B generator this turn. */
  systemPrompt: string;
  /** Number of prior chat-history messages the generator received. */
  historyLength: number;
}

describe('E2E conversation flow (Nest TestingModule)', () => {
  let moduleRef: TestingModule;
  let chat: ChatService;
  let redis: RedisService;
  let fakeClient: FakeRedisClient;
  let llm: LlmHarness;
  let vectorCalls: VectorCall[];
  let createdOrders: any[];
  let queue: { add: jest.Mock };
  let conv: string;
  let turns: number;
  let seq = 0;

  beforeAll(() => {
    Logger.overrideLogger(false); // keep the test output readable
  });
  afterAll(() => {
    Logger.overrideLogger(['log', 'warn', 'error']);
  });

  beforeEach(async () => {
    conv = `conv-e2e-${++seq}`;
    turns = 0;
    vectorCalls = [];
    createdOrders = [];
    fakeClient = new FakeRedisClient();
    queue = { add: jest.fn(async () => ({ id: 'job-1' })) };

    // Real RedisService (session hydration, TTL handling) on top of the in-memory client.
    redis = new RedisService(new ConfigService({}));
    (redis as any).client = fakeClient;

    llm = new LlmHarness(
      LIVE ? new LlmService(new ConfigService({ groq: { apiKey: process.env.GROQ_API_KEY } })) : undefined,
    );

    const ordersDouble = {
      create: jest.fn(async (input: any) => {
        createdOrders.push(input);
        return { id: `order-${createdOrders.length}` };
      }),
    };
    const prismaDouble = { message: { findMany: jest.fn(async () => []) } };

    moduleRef = await Test.createTestingModule({
      providers: [
        ChatService,
        IntentService,
        { provide: STORE_PROVIDER, useClass: LocalDbStoreProvider },
        { provide: LlmService, useValue: llm },
        { provide: VectorSearchService, useValue: createVectorSearchDouble(vectorCalls) },
        { provide: RedisService, useValue: redis },
        { provide: PrismaService, useValue: prismaDouble },
        { provide: OrdersService, useValue: ordersDouble },
        { provide: Queue, useValue: queue }, // @InjectQueue is stubbed above, so Nest resolves by type
      ],
    }).compile();

    chat = moduleRef.get(ChatService);
  });

  afterEach(async () => {
    fakeClient.clear();
    await moduleRef.close();
    jest.clearAllMocks();
  });

  /** Sends one user message through the real pipeline and snapshots everything worth asserting on. */
  async function say(user: string, script: { intent: object; reply: string }): Promise<TurnResult> {
    turns++;
    if (LIVE && turns > 1) {
      // Pace live Groq API calls to stay comfortably within free-tier TPM/RPM limits.
      await new Promise((r) => setTimeout(r, 2200));
    }
    if (!LIVE) llm.script(script.intent, script.reply);

    const res = await chat.processMessage(TENANT, user, conv);

    expect(res.metadata?.fallback).toBeUndefined(); // the pipeline must not have hit its error fallback
    if (!LIVE) expect(llm.unconsumed).toBe(0); // exactly one 20B call and one 120B call per turn

    const intentCall = llm.intentCalls[llm.intentCalls.length - 1];
    const generation = llm.responseCalls[llm.responseCalls.length - 1];
    expect(intentCall.user).toBe(user);
    expect(generation.user).toBe(user);
    expect(res.reply).not.toMatch(BURMESE_OR_THAI);

    const session = await redis.getSessionState(TENANT, conv);
    if (LIVE) {
      // Diagnostics: real models are non-deterministic, so show what they actually decided.
      // eslint-disable-next-line no-console
      console.log(`[live] turn ${turns} "${user}" -> ${res.intent} | stage=${session.stage} | cart=${session.cart.length} | pending=${session.pendingItem?.productName ?? '-'}`);
    }

    return {
      res,
      reply: res.reply,
      session,
      intentPrompt: intentCall.system,
      systemPrompt: generation.system,
      historyLength: generation.history.length,
    };
  }

  const sessionKey = () => `session:state:${TENANT}:${conv}`;
  const productCacheKeys = () => [...fakeClient.store.keys()].filter((k) => k.startsWith('cache:products:v3:'));

  /** Every turn persists the exchange through the BullMQ job that feeds Postgres. */
  function expectPersisted(lastReply: string) {
    expect(queue.add).toHaveBeenCalledTimes(turns);
    const [name, payload] = queue.add.mock.calls[turns - 1];
    expect(name).toBe('save-history');
    expect(payload).toMatchObject({ tenantId: TENANT, conversationId: conv, aiResponse: lastReply });
  }

  /* ======================================================================== */
  /*  Scenario A                                                              */
  /* ======================================================================== */
  describe('Scenario A: simple direct purchase (all-in-one extraction)', () => {
    it('greets, runs filtered hybrid search, extracts every slot in one turn, collects info and confirms', async () => {
      const cargo = byId('adidas-women-pants-cargo');

      // ---- Turn 1: greeting ------------------------------------------------
      const t1 = await say('Hi there', {
        intent: intentJson('GREETING'),
        reply: "Hello! I'm your AI store assistant. How can I help you today?",
      });
      expect(t1.res.intent).toBe('GREETING');
      expect(t1.session.stage).toBe(ChatStage.IDLE);
      expect(t1.session.cart).toEqual([]);
      expect(t1.historyLength).toBe(0);
      strict(() => {
        expect(t1.intentPrompt).toContain('currentState: IDLE');
        expect(t1.intentPrompt).toContain('lastBotMessage: None');
        expect(t1.systemPrompt).toContain('Current Chat Stage: IDLE');
        expect(t1.systemPrompt).toContain('CUSTOMER GREETING');
        expect(t1.systemPrompt).toContain(ENGLISH_ONLY_INSTRUCTION);
        expect(t1.session.lastBotMessage).toBe(t1.reply);
      });

      // ---- Turn 2: product search with metadata filters --------------------
      const t2 = await say("Do you have Adidas women's pants?", {
        intent: intentJson('QUERY_PRODUCT', {
          product: "Adidas women's pants",
          brand: 'Adidas',
          targetGender: 'Women',
        }),
        reply:
          "Yes! We have the Adidas Women's Cargo Pants ($64.99), Joggers ($58.99) and Track Pants ($61.99). Which one would you like?",
      });
      expect(t2.res.intent).toBe('QUERY_PRODUCT');
      expect(t2.historyLength).toBe(2);

      // Hybrid search received the structured filters, with the raw query kept for FTS + embeddings.
      expect(vectorCalls).toHaveLength(1);
      expect(vectorCalls[0]).toMatchObject({
        query: "Adidas women's pants",
        limit: 4,
        threshold: 0.25,
        filters: { brand: 'Adidas', targetGender: 'Women' },
      });
      strict(() => expect((vectorCalls[0].filters as any).categoryType).toBeNull());
      const names = t2.res.products!.map((p) => p.name);
      expect(names.slice(0, 3)).toEqual([
        "Adidas Women's Cargo Pants",
        "Adidas Women's Joggers",
        "Adidas Women's Track Pants",
      ]);
      expect(t2.res.products!.every((p) => p.brand === 'Adidas')).toBe(true);
      expect(names).not.toContain("Nike Men's Cargo Pants");
      // The v3 cache key carries the active filters.
      strict(() =>
        expect(productCacheKeys()).toContain("cache:products:v3:tenant-e2e:adidas women's pants:adidas:women:all:4"),
      );
      // The top hit becomes the anchor for follow-ups like "the black ones".
      expect(t2.session.lastViewedProduct).toEqual({ id: cargo.id, name: cargo.name });
      expect(t2.session.lastAction).toBe('QUERY_PRODUCT');
      strict(() => {
        expect(t2.intentPrompt).toContain(`lastBotMessage: ${t1.reply}`);
        expect(t2.systemPrompt).toContain('RELEVANT PRODUCTS FOUND');
        expect(t2.systemPrompt).toContain(`Product: "${cargo.name}"`);
        expect(t2.systemPrompt).toContain('Colors: Black, Olive, Red, Sand');
        expect(t2.systemPrompt).toContain('Sizes: XS, S, M, L, XL');
      });

      // ---- Turn 3: every slot in one message -> straight to info collection
      const t3 = await say('I want 2 pairs of the black ones in size M', {
        intent: intentJson('ADD_TO_CART', { color: 'Black', size: 'M', quantity: 2 }),
        reply:
          "I've added 2x Adidas Women's Cargo Pants (Black, Size M) ($129.98) to your cart. Would you like to checkout now, or keep browsing for anything else? If you're ready to order, please share your full name, phone number, and shipping address.",
      });
      expect(t3.res.intent).toBe('ADD_TO_CART');
      expect(t3.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t3.session.pendingItem).toBeUndefined();
      expect(t3.session.cart).toEqual([
        { productId: cargo.id, name: cargo.name, price: 64.99, quantity: 2, color: 'Black', size: 'M' },
      ]);
      // "the black ones" resolved through lastViewedProduct.
      expect(vectorCalls[1]).toMatchObject({ query: cargo.name, limit: 1 });
      strict(() => {
        expect(vectorCalls[1].filters).toBeUndefined();
        expect(t3.intentPrompt).toContain(`Product being viewed: ${cargo.name}`);
        expect(t3.systemPrompt).toContain('COLLECTING USER INFO STAGE');
        expect(t3.systemPrompt).toContain(`Newly Added to Cart: 2x ${cargo.name} (Black, Size M)`);
        expect(t3.systemPrompt).toContain('POST ADD-TO-CART NEXT-STEP GUIDANCE');
        expect(t3.systemPrompt).toContain('Would you like to checkout now, or keep browsing');
        expect(t3.systemPrompt).toContain('Missing required fields: Full Name, Phone Number, Shipping Address');
        expect(t3.systemPrompt).toContain(NO_DEAD_END_INSTRUCTION);
        expect(t3.systemPrompt).not.toContain('VARIANT SELECTION');
        expect(t3.reply).toMatch(/checkout|browsing/i);
      });

      // ---- Turn 4: all customer details in one message -> order summary ----
      const t4 = await say('My name is Sarah, phone 0912345678, address 123 Main St, Yangon', {
        intent: intentJson('COLLECT_INFO', {
          name: 'Sarah',
          phone: '0912345678',
          address: '123 Main St, Yangon',
        }),
        reply:
          "Thanks Sarah! Order summary: 2x Adidas Women's Cargo Pants (Black, M) - $129.98, shipping to 123 Main St, Yangon. Reply 'Yes' to confirm.",
      });
      expect(t4.session.stage).toBe(ChatStage.CONFIRMING_ORDER);
      expect(t4.session.draftOrder).toEqual({
        name: 'Sarah',
        phone: '0912345678',
        address: '123 Main St, Yangon',
      });
      expect(t4.session.cart).toHaveLength(1);
      expect(createdOrders).toHaveLength(0); // nothing is created before the customer confirms
      strict(() => {
        expect(t4.intentPrompt).toContain('currentState: COLLECTING_USER_INFO');
        expect(t4.intentPrompt).toContain('Missing checkout fields: name, phone, address');
        expect(t4.intentPrompt).toContain(`Cart: 2x ${cargo.name} (Black / M)`);
        expect(t4.systemPrompt).toContain('ORDER CONFIRMATION STAGE');
        expect(t4.systemPrompt).toContain('- Recipient Name: Sarah');
        expect(t4.systemPrompt).toContain('- Shipping Address: 123 Main St, Yangon');
        expect(t4.systemPrompt).toContain(`- ${cargo.name} (Black, Size M) (Qty: 2) - $129.98`);
        expect(t4.systemPrompt).toContain('Total Amount: $129.98');
        expect(t4.systemPrompt).toContain('The order has NOT been placed yet');
      });

      // ---- Turn 5: affirmation is read against CONFIRMING_ORDER -> order ---
      const t5 = await say('Yes, looks good', {
        intent: intentJson('CONFIRM_ORDER'),
        reply: 'Thank you Sarah! Your order has been placed.',
      });
      expect(t5.res.intent).toBe('CONFIRM_ORDER'); // not CHIT_CHAT
      expect(createdOrders).toHaveLength(1);
      expect(createdOrders[0]).toMatchObject({
        tenantId: TENANT,
        status: 'accepted',
        customer: { name: 'Sarah', phone: '0912345678', address: '123 Main St, Yangon' },
        cart: [{ productId: cargo.id, quantity: 2, color: 'Black', size: 'M' }],
      });
      expect(createdOrders[0].totalAmount).toBeCloseTo(129.98, 2);
      expect(t5.res.orderSummary!.orderNumber).toMatch(/^ORD-\d{5}$/);
      expect(t5.res.orderSummary!.orderNumber).toBe(createdOrders[0].orderNumber);
      expect(t5.res.orderSummary!.items[0]).toMatchObject({ name: cargo.name, color: 'Black', size: 'M', quantity: 2 });
      // Session fully reset back to IDLE.
      expect(fakeClient.store.has(sessionKey())).toBe(false);
      expect(t5.session).toMatchObject({ stage: ChatStage.IDLE, cart: [], draftOrder: {} });
      expect(t5.session.pendingItem).toBeUndefined();
      expect(t5.res.metadata?.stage).toBe(ChatStage.IDLE);
      strict(() => {
        expect(t5.intentPrompt).toContain('currentState: CONFIRMING_ORDER');
        expect(t5.intentPrompt).toContain(`lastBotMessage: ${t4.reply}`);
        expect(t5.intentPrompt).toContain('Do NOT treat affirmations as casual chit-chat');
        expect(t5.systemPrompt).toContain('ORDER PLACED SUCCESSFULLY');
        expect(t5.systemPrompt).toContain(`Order Number: #${createdOrders[0].orderNumber}`);
        expect(t5.systemPrompt).toContain('finding anything else today');
        expect(t5.systemPrompt).toContain(NO_DEAD_END_INSTRUCTION);
      });

      // ChatService caps prompt history at the last 4 messages (2 user + 2 assistant turns) to protect TPM.
      expect(t5.historyLength).toBe(4);
      expectPersisted(t5.reply);
    });
  });

  /* ======================================================================== */
  /*  Scenario B                                                              */
  /* ======================================================================== */
  describe('Scenario B: mid-conversation context drift & recall', () => {
    it('keeps the pending item and the pending order alive through chatter, then completes', async () => {
      const cargo = byId('nike-men-pants-cargo');

      // ---- Turn 1: partial request -> slot-filling -------------------------
      const t1 = await say('I want cargo pants', {
        intent: intentJson('ADD_TO_CART', { product: 'cargo pants' }),
        reply: "Great choice! Which color (Black, Olive, Red, Sand) and size (S, M, L, XL, XXL) would you like, and how many?",
      });
      expect(t1.session.stage).toBe(ChatStage.SELECTING_VARIANT);
      expect(t1.session.cart).toEqual([]);
      expect(t1.session.pendingItem).toMatchObject({
        productId: cargo.id,
        productName: cargo.name,
        price: 68,
        availableColors: ['Black', 'Olive', 'Red', 'Sand'],
        availableSizes: ['S', 'M', 'L', 'XL', 'XXL'],
        selectedColor: null,
        selectedSize: null,
        quantity: null,
      });
      strict(() => {
        expect(t1.systemPrompt).toContain('VARIANT SELECTION (SLOT-FILLING) STAGE');
        expect(t1.systemPrompt).toContain(`Product Selected: ${cargo.name} ($68.00)`);
        expect(t1.systemPrompt).toContain('Available Colors: Black, Olive, Red, Sand');
        expect(t1.systemPrompt).toContain('Available Sizes: S, M, L, XL, XXL');
        expect(t1.systemPrompt).toContain('Already Selected Slots: None yet');
        expect(t1.systemPrompt).toContain('Missing Required Slots: color, size, quantity');
        expect(t1.systemPrompt).toContain("Do NOT ask for the customer's name, phone number, or shipping address yet");
      });

      // ---- Turn 2: drift #1 (chatter) -> pendingItem preserved, bot steers back
      const t2 = await say("Wait a sec, it's raining so hard today lol", {
        intent: intentJson('CHIT_CHAT'),
        reply: 'Stay dry out there! Now, which color and size of the Nike Men\'s Cargo Pants would you like?',
      });
      expect(t2.res.intent).toBe('CHIT_CHAT');
      expect(t2.session.stage).toBe(ChatStage.SELECTING_VARIANT);
      expect(t2.session.pendingItem).toEqual(t1.session.pendingItem); // untouched by the drift
      expect(t2.session.lastAction).toBe('ADD_TO_CART'); // chit-chat never overwrites the anchor
      expect(t2.session.cart).toEqual([]);
      strict(() => {
        expect(t2.intentPrompt).toContain('currentState: SELECTING_VARIANT');
        expect(t2.intentPrompt).toContain(`Item being configured: ${cargo.name}`);
        expect(t2.intentPrompt).toContain('still missing: color, size, quantity');
        expect(t2.intentPrompt).toContain(`lastBotMessage: ${t1.reply}`);
        expect(t2.systemPrompt).toContain('VARIANT SELECTION (SLOT-FILLING) STAGE');
        expect(t2.systemPrompt).toContain('CONVERSATION STEERING');
        expect(t2.systemPrompt).toContain(`Configuring item: ${cargo.name} (missing: color, size, quantity)`);
        expect(t2.systemPrompt).toContain('ONE friendly sentence');
        expect(t2.systemPrompt).toContain('IMMEDIATELY steer them back');
        expect(t2.systemPrompt).toContain(`(lastBotMessage): "${t1.reply}"`);
        expect(t2.systemPrompt).toContain('steer them back to choosing the remaining options (color, size, quantity)');
        expect(t2.systemPrompt).toContain('Do NOT ask for shipping or contact details yet');
      });

      // ---- Turn 3: partial slot-fill (color + size) -> quantity still missing
      const t3 = await say('Olive color, size L', {
        intent: intentJson('ADD_TO_CART', { color: 'Olive', size: 'L' }),
        reply: 'Olive in size L, nice. How many pieces would you like?',
      });
      expect(t3.session.stage).toBe(ChatStage.SELECTING_VARIANT);
      expect(t3.session.pendingItem).toMatchObject({ selectedColor: 'Olive', selectedSize: 'L', quantity: null });
      expect(t3.session.cart).toEqual([]);
      strict(() => {
        expect(t3.systemPrompt).toContain('Already Selected Slots: Color: Olive, Size: L');
        expect(t3.systemPrompt).toContain('Missing Required Slots: quantity');
        expect(t3.systemPrompt).not.toContain('Missing Required Slots: color');
      });

      // ---- Turn 4: drift #2 (unrelated question) -> recall quantity question
      const t4 = await say('What time does your shop close?', {
        intent: intentJson('UNKNOWN'),
        reply: 'Our online store never closes, so you can order any time! How many Olive, size L cargo pants would you like?',
      });
      expect(['CHIT_CHAT', 'UNKNOWN']).toContain(t4.res.intent);
      strict(() => expect(t4.res.intent).toBe('UNKNOWN'));
      expect(t4.session.stage).toBe(ChatStage.SELECTING_VARIANT);
      expect(t4.session.pendingItem).toMatchObject({ selectedColor: 'Olive', selectedSize: 'L', quantity: null });
      strict(() => {
        expect(t4.intentPrompt).toContain('selected: color=Olive, size=L, quantity=MISSING');
        expect(t4.intentPrompt).toContain('still missing: quantity');
        expect(t4.systemPrompt).toContain('CONVERSATION STEERING');
        expect(t4.systemPrompt).toContain(`Configuring item: ${cargo.name} (missing: quantity)`);
        expect(t4.systemPrompt).toContain('Already Selected Slots: Color: Olive, Size: L');
        expect(t4.systemPrompt).toContain('Still needed: quantity.');
        expect(t4.systemPrompt).toContain(`(lastBotMessage): "${t3.reply}"`);
      });

      // ---- Turn 5: resume + complete -> item in cart, info collection ------
      const t5 = await say('Just 1 piece', {
        intent: intentJson('ADD_TO_CART', { quantity: 1 }),
        reply: "Added 1x Nike Men's Cargo Pants (Olive, L) to your cart. What's your full name, phone number and shipping address?",
      });
      expect(t5.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t5.session.pendingItem).toBeUndefined();
      expect(t5.session.cart).toEqual([
        { productId: cargo.id, name: cargo.name, price: 68, quantity: 1, color: 'Olive', size: 'L' },
      ]);
      strict(() => {
        expect(t5.systemPrompt).toContain('COLLECTING USER INFO STAGE');
        expect(t5.systemPrompt).toContain(`Newly Added to Cart: 1x ${cargo.name} (Olive, Size L)`);
      });

      // ---- Turn 6a: customer details -> CONFIRMING_ORDER -------------------
      const t6a = await say('Priya Nair, 0987001122, 88 River Rd, Mandalay', {
        intent: intentJson('COLLECT_INFO', { name: 'Priya Nair', phone: '0987001122', address: '88 River Rd, Mandalay' }),
        reply: "Thanks Priya! 1x Nike Men's Cargo Pants (Olive, L) - $68.00. Reply 'Yes' to confirm your order.",
      });
      expect(t6a.session.stage).toBe(ChatStage.CONFIRMING_ORDER);
      strict(() => expect(t6a.systemPrompt).toContain('ORDER CONFIRMATION STAGE'));

      // ---- Turn 6b: drift during confirmation -> pending order survives ----
      const t6b = await say('hmm not sure yet, tell me a joke', {
        intent: intentJson('CHIT_CHAT'),
        reply: "Why did the pants go to school? To get a little smarter! Shall I place your order - reply Yes to confirm or No to cancel?",
      });
      expect(t6b.res.intent).toBe('CHIT_CHAT');
      expect(t6b.session.stage).toBe(ChatStage.CONFIRMING_ORDER);
      expect(t6b.session.cart).toEqual(t5.session.cart);
      expect(t6b.session.draftOrder).toEqual(t6a.session.draftOrder);
      expect(createdOrders).toHaveLength(0);
      strict(() => {
        expect(t6b.intentPrompt).toContain('currentState: CONFIRMING_ORDER');
        expect(t6b.intentPrompt).toContain(`Cart: 1x ${cargo.name} (Olive / L)`);
        expect(t6b.systemPrompt).toContain('ORDER CONFIRMATION STAGE');
        expect(t6b.systemPrompt).toContain('CONVERSATION STEERING');
        expect(t6b.systemPrompt).toContain(`Pending cart: 1x ${cargo.name} (Olive, Size L)`);
        expect(t6b.systemPrompt).toContain(
          'Order confirmation is pending. After your short acknowledgement, ask whether they want to proceed with the order confirmation or make changes.',
        );
        expect(t6b.systemPrompt).toContain('The order has NOT been placed yet');
      });

      // ---- Turn 7: confirm -> order created --------------------------------
      const t7 = await say('Okay confirm it', {
        intent: intentJson('CONFIRM_ORDER'),
        reply: 'Your order has been placed. Thank you Priya!',
      });
      expect(t7.res.intent).toBe('CONFIRM_ORDER');
      expect(createdOrders).toHaveLength(1);
      expect(createdOrders[0]).toMatchObject({
        tenantId: TENANT,
        customer: { name: 'Priya Nair', phone: '0987001122', address: '88 River Rd, Mandalay' },
        cart: [{ productId: cargo.id, quantity: 1, color: 'Olive', size: 'L' }],
      });
      expect(t7.res.orderSummary!.orderNumber).toMatch(/^ORD-\d{5}$/);
      expect(fakeClient.store.has(sessionKey())).toBe(false);
      expect(t7.session).toMatchObject({ stage: ChatStage.IDLE, cart: [] });
      strict(() => expect(t7.systemPrompt).toContain('ORDER PLACED SUCCESSFULLY'));

      expect(t7.historyLength).toBe(4);
      expectPersisted(t7.reply);
    });
  });

  /* ======================================================================== */
  /*  Scenario C                                                              */
  /* ======================================================================== */
  describe('Scenario C: multi-item cart, multi-turn info collection & cancellation', () => {
    it('builds a two-item cart, collects details across turns and cancels everything', async () => {
      const hoodie = byId('nike-men-hoodie-pullover');
      const tee = byId('uniqlo-men-tshirt-classic');

      // ---- Turn 1a: browse Nike hoodies (brand + category filters) ---------
      const t1a = await say('Show me Nike hoodies', {
        intent: intentJson('QUERY_PRODUCT', { product: 'Nike hoodies', brand: 'Nike', categoryType: 'Hoodies' }),
        reply: "We have the Nike Men's Pullover Hoodie ($74.99) and the Fleece Hoodie ($79.99). Interested in one?",
      });
      expect(vectorCalls[0]).toMatchObject({
        filters: { brand: 'Nike', categoryType: 'Hoodies' },
      });
      strict(() => {
        expect(vectorCalls[0].query).toBe('Nike hoodies');
        expect((vectorCalls[0].filters as any).targetGender).toBeNull();
        expect(productCacheKeys()).toContain('cache:products:v3:tenant-e2e:nike hoodies:nike:all:hoodies:4');
      });
      expect(t1a.res.products!.map((p) => p.name)).toEqual([hoodie.name, "Nike Men's Fleece Hoodie"]);
      expect(t1a.session.lastViewedProduct).toEqual({ id: hoodie.id, name: hoodie.name });

      // ---- Turn 1b: pick one with the variant missing -> slot-filling ------
      const t1b = await say("I'll take the pullover hoodie", {
        intent: intentJson('ADD_TO_CART', { product: hoodie.name }),
        reply: 'Which color (Black, Navy, Burgundy) and size (S-XXL) would you like?',
      });
      expect(t1b.session.stage).toBe(ChatStage.SELECTING_VARIANT);
      expect(t1b.session.pendingItem).toMatchObject({ productId: hoodie.id, selectedColor: null, selectedSize: null });
      strict(() => expect(t1b.systemPrompt).toContain('Available Colors: Black, Navy, Burgundy'));

      // ---- Turn 1c: fill color & size (+ quantity 1) -> first cart item ----
      const t1c = await say('Navy in size L, just one', {
        intent: intentJson('ADD_TO_CART', { color: 'Navy', size: 'L', quantity: 1 }),
        reply:
          "I've added 1x Nike Men's Pullover Hoodie (Navy, Size L) ($74.99) to your cart. Would you like to checkout now, or keep browsing for anything else?",
      });
      expect(t1c.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t1c.session.cart).toEqual([
        { productId: hoodie.id, name: hoodie.name, price: 74.99, quantity: 1, color: 'Navy', size: 'L' },
      ]);
      strict(() => {
        expect(t1c.systemPrompt).toContain('POST ADD-TO-CART NEXT-STEP GUIDANCE');
        expect(t1c.systemPrompt).toContain('Would you like to checkout now, or keep browsing');
        expect(t1c.reply).toMatch(/checkout.*browsing|browsing.*checkout/i);
      });

      // ---- Turn 2a: browse something else mid-checkout; cart must survive --
      const t2a = await say('Actually, also show me Uniqlo t-shirts', {
        intent: intentJson('QUERY_PRODUCT', { product: 'Uniqlo t-shirts', brand: 'Uniqlo', categoryType: 'T-Shirts' }),
        reply: "Your cart is safe! We have the Uniqlo Men's Classic Tee ($19.99) and the Unisex Oversized Tee ($24.99).",
      });
      expect(vectorCalls[vectorCalls.length - 1]).toMatchObject({
        filters: { brand: 'Uniqlo', categoryType: 'T-Shirts' },
      });
      strict(() => {
        expect(vectorCalls[vectorCalls.length - 1].query).toBe('Uniqlo t-shirts');
        expect((vectorCalls[vectorCalls.length - 1].filters as any).targetGender).toBeNull();
      });
      expect(t2a.res.products!.map((p) => p.name)).toEqual([tee.name, 'Uniqlo Unisex Oversized Tee']);
      expect(t2a.session.cart).toEqual(t1c.session.cart); // existing item preserved
      expect(t2a.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t2a.session.lastViewedProduct).toEqual({ id: tee.id, name: tee.name });
      strict(() => {
        expect(t2a.intentPrompt).toContain(`Cart: 1x ${hoodie.name} (Navy / L)`);
        // The generator must actually receive the results even though checkout is in progress.
        expect(t2a.systemPrompt).toContain('COLLECTING USER INFO STAGE');
        expect(t2a.systemPrompt).toContain('CUSTOMER IS BROWSING MID-CHECKOUT');
        expect(t2a.systemPrompt).toContain(`${tee.name} - $19.99`);
        expect(t2a.systemPrompt).toContain('Colors: White, Black, Navy');
      });

      // ---- Turn 2b: add 2 white XL tees -> second line item ----------------
      const t2b = await say('Add 2 white ones in XL', {
        intent: intentJson('ADD_TO_CART', { color: 'White', size: 'XL', quantity: 2 }),
        reply: "Added 2x Uniqlo Men's Classic Tee (White, XL). What's your name and phone number?",
      });
      expect(t2b.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t2b.session.pendingItem).toBeUndefined();
      expect(t2b.session.cart).toEqual([
        { productId: hoodie.id, name: hoodie.name, price: 74.99, quantity: 1, color: 'Navy', size: 'L' },
        { productId: tee.id, name: tee.name, price: 19.99, quantity: 2, color: 'White', size: 'XL' },
      ]);
      strict(() => {
        expect(t2b.systemPrompt).toContain(`Newly Added to Cart: 2x ${tee.name} (White, Size XL)`);
        expect(t2b.systemPrompt).toContain(`Cart Items: 1x ${hoodie.name} (Navy, Size L), 2x ${tee.name} (White, Size XL)`);
        expect(t2b.systemPrompt).toContain('Cart Summary: 3 item(s) | Subtotal: $114.97');
        expect(t2b.systemPrompt).toContain('POST ADD-TO-CART NEXT-STEP GUIDANCE');
      });

      // ---- Turn 3a: name + phone first -> still collecting -----------------
      const t3a = await say("I'm Mia Chen, phone 0987654321", {
        intent: intentJson('COLLECT_INFO', { name: 'Mia Chen', phone: '0987654321' }),
        reply: 'Thanks Mia! What shipping address should we use?',
      });
      expect(t3a.session.stage).toBe(ChatStage.COLLECTING_USER_INFO);
      expect(t3a.session.draftOrder).toEqual({ name: 'Mia Chen', phone: '0987654321' });
      strict(() => {
        expect(t3a.systemPrompt).toContain('Already collected: Name: Mia Chen, Phone: 0987654321');
        expect(t3a.systemPrompt).toContain('Missing required fields: Shipping Address');
      });

      // ---- Turn 3b: address in a separate turn -> order summary ------------
      const t3b = await say('Ship to 45 Lake Rd, Mandalay', {
        intent: intentJson('COLLECT_INFO', { address: '45 Lake Rd, Mandalay' }),
        reply: "Here's your order: 1x Nike Men's Pullover Hoodie (Navy, L) and 2x Uniqlo Men's Classic Tee (White, XL), total $114.97. Reply 'Yes' to confirm.",
      });
      expect(t3b.session.stage).toBe(ChatStage.CONFIRMING_ORDER);
      expect(t3b.session.draftOrder).toEqual({ name: 'Mia Chen', phone: '0987654321', address: '45 Lake Rd, Mandalay' });
      expect(t3b.session.cart).toHaveLength(2);
      strict(() => {
        expect(t3b.systemPrompt).toContain('ORDER CONFIRMATION STAGE');
        expect(t3b.systemPrompt).toContain(`- ${hoodie.name} (Navy, Size L) (Qty: 1) - $74.99`);
        expect(t3b.systemPrompt).toContain(`- ${tee.name} (White, Size XL) (Qty: 2) - $39.98`);
        expect(t3b.systemPrompt).toContain('Total Amount: $114.97');
      });

      // ---- Turn 4: reject at confirmation -> everything is wiped -----------
      const t4 = await say('No, cancel everything', {
        intent: intentJson('CANCEL_ORDER'),
        reply: 'No problem - your order has been cancelled and your cart is empty. Anything else I can help with?',
      });
      expect(t4.res.intent).toBe('CANCEL_ORDER');
      expect(createdOrders).toHaveLength(0);
      expect(fakeClient.store.has(sessionKey())).toBe(false);
      expect(t4.session).toMatchObject({ stage: ChatStage.IDLE, cart: [], draftOrder: {} });
      expect(t4.session.pendingItem).toBeUndefined();
      expect(t4.session.lastViewedProduct).toBeUndefined();
      expect(t4.res.metadata?.stage).toBe(ChatStage.IDLE);
      strict(() => {
        expect(t4.intentPrompt).toContain('currentState: CONFIRMING_ORDER');
        expect(t4.systemPrompt).toContain('ORDER CANCELLED');
        expect(t4.systemPrompt).toContain('Current Chat Stage: IDLE');
      });

      expectPersisted(t4.reply);
    });
  });
});
