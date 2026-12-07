import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { IntentService, IntentType, IntentResult } from './intent.service';
import { LlmService } from './llm.service';
import {
  IStoreProvider,
  OrderSummaryResult,
  ProductItem,
  ProductSearchFilters,
  STORE_PROVIDER,
} from '../products/interfaces/store-provider.interface';
import { PrismaService } from '../database/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { RedisService } from '../redis/redis.service';
import { RedisChatMessageHistory } from '../redis/redis-chat-history';
import { BaseMessage } from '@langchain/core/messages';
import { ChatPromptTemplate, MessagesPlaceholder } from '@langchain/core/prompts';
import { RunnableLambda, RunnableWithMessageHistory } from '@langchain/core/runnables';
import { randomUUID } from 'crypto';
import {
  CartItem,
  ChatStage,
  PendingItem,
  UserSessionState,
  missingSlots,
} from '../redis/session-state';
import { buildStageAwareSystemPrompt } from './chat-response.prompt';
import { applySlotValues, isSameProduct } from './variant-slots';

/** Cap prompt history to the last 4 messages (2 user turns + 2 assistant turns) to prevent TPM spikes. */
export const MAX_PROMPT_HISTORY_MESSAGES = 4;

export interface ChatResponse {
  conversationId: string;
  intent: IntentType;
  confidence: number;
  reply: string;
  products?: ProductItem[];
  suggestedProducts?: ProductItem[];
  orderSummary?: OrderSummaryResult | null;
  metadata?: Record<string, any>;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly intentService: IntentService,
    @Inject(STORE_PROVIDER)
    private readonly storeProvider: IStoreProvider,
    private readonly llmService: LlmService,
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
    private readonly redisService: RedisService,
    @InjectQueue('chat-persistence')
    private readonly chatPersistenceQueue: Queue,
  ) {}

  /** Reply chain that keeps the chat history in Redis and caps prompt context to the last 4 messages. */
  private createHistoryRunnable() {
    const trimHistory = new RunnableLambda({
      func: (params: { systemContext: string; input: string; chat_history?: BaseMessage[] }) => ({
        ...params,
        chat_history: Array.isArray(params.chat_history)
          ? params.chat_history.slice(-MAX_PROMPT_HISTORY_MESSAGES)
          : [],
      }),
    });

    const prompt = ChatPromptTemplate.fromMessages([
      ['system', '{systemContext}'],
      new MessagesPlaceholder('chat_history'),
      ['human', '{input}'],
    ]);

    const chain = trimHistory.pipe(prompt).pipe(this.llmService.getResponseModel());

    return new RunnableWithMessageHistory({
      runnable: chain,
      getMessageHistory: async (sessionId: string) => {
        const [tenantId, conversationId] = sessionId.split(':');
        return new RedisChatMessageHistory({
          tenantId,
          conversationId,
          redisService: this.redisService,
          prisma: this.prisma,
          ttlSeconds: 86400, // 24 hours
        });
      },
      inputMessagesKey: 'input',
      historyMessagesKey: 'chat_history',
    });
  }

  /** Runs one customer message through the whole flow and returns the reply. */
  async processMessage(
    tenantId: string,
    userMessage: string,
    conversationId?: string,
  ): Promise<ChatResponse> {
    const activeConversationId = conversationId || randomUUID();
    this.logger.log(
      `Processing message for tenant [${tenantId}], conversation [${activeConversationId}]: "${userMessage}"`,
    );

    try {
      // Load this chat's saved session
      let session = await this.redisService.getSessionState(tenantId, activeConversationId);

      // Ask the intent model what the customer wants, given where the chat is
      const intentResult = await this.intentService.classifyIntent(userMessage, {
        currentState: session.stage,
        lastBotMessage: session.lastBotMessage,
        cart: session.cart,
        draftOrder: session.draftOrder,
        pendingItem: session.pendingItem,
        lastViewedProduct: session.lastViewedProduct,
        lastAction: session.lastAction,
      });

      this.logger.log(
        `Detected Intent: ${intentResult.intent} (Confidence: ${(intentResult.confidence * 100).toFixed(1)}%, Stage: ${session.stage})`,
      );

      // Update the session and fetch any products or orders we need
      const { systemContext, products, orderSummary, updatedSession, metadata } =
        await this.handleSessionAndContext(
          tenantId,
          userMessage,
          intentResult,
          session,
          activeConversationId,
        );

      session = updatedSession;

      // Write the reply
      const runnableChain = this.createHistoryRunnable();
      const sessionId = `${tenantId}:${activeConversationId}`;

      const response = await runnableChain.invoke(
        {
          systemContext,
          input: userMessage,
        },
        {
          configurable: { sessionId },
        },
      );

      const reply =
        typeof response.content === 'string'
          ? response.content
          : JSON.stringify(response.content);

      // Keep our reply so we can steer back to it if the customer drifts
      session.lastBotMessage = reply.slice(0, 300);
      if (this.shouldPersistSession(session)) {
        await this.redisService.setSessionState(tenantId, activeConversationId, session);
      }

      // Save the exchange to Postgres in the background so the reply isn't delayed
      this.chatPersistenceQueue
        .add('save-history', {
          tenantId,
          conversationId: activeConversationId,
          userMessage,
          aiResponse: reply,
          metadata: { ...metadata, stage: session.stage },
        })
        .then((job) => {
          this.logger.log(
            `Enqueued background DB persistence job [${job.id}] for conversation [${activeConversationId}]`,
          );
        })
        .catch((err) => {
          this.logger.warn(`Failed to enqueue chat persistence job to BullMQ: ${err.message}`);
        });

      return {
        conversationId: activeConversationId,
        intent: intentResult.intent,
        confidence: intentResult.confidence,
        reply,
        products,
        suggestedProducts: products,
        orderSummary,
        metadata: { ...metadata, stage: session.stage },
      };
    } catch (error) {
      this.logger.warn(
        `Error during processMessage for tenant [${tenantId}], conv [${activeConversationId}]: ${error.message}`,
      );

      const fallbackReply =
        "Hello! I'm your AI store assistant. I'm currently having trouble reaching all catalog services, but I'm here to help you. How can I assist you today?";

      return {
        conversationId: activeConversationId,
        intent: IntentType.UNKNOWN,
        confidence: 0.0,
        reply: fallbackReply,
        products: [],
        suggestedProducts: [],
        orderSummary: null,
        metadata: { fallback: true, error: error.message },
      };
    }
  }

  /** Adds the pending item to the cart once color, size and quantity are all set. */
  private completePendingItem(session: UserSessionState): CartItem | null {
    const pending = session.pendingItem;
    if (!pending) return null;

    if (missingSlots(pending).length > 0) {
      session.stage = ChatStage.SELECTING_VARIANT;
      return null;
    }

    const quantity = pending.quantity || 1;
    const color = pending.selectedColor ?? null;
    const size = pending.selectedSize ?? null;

    const existingItem = session.cart.find(
      (c) =>
        (c.productId === pending.productId ||
          c.name.toLowerCase() === pending.productName.toLowerCase()) &&
        (c.color ?? null) === color &&
        (c.size ?? null) === size,
    );

    let added: CartItem;
    if (existingItem) {
      existingItem.quantity += quantity;
      added = existingItem;
    } else {
      added = {
        productId: pending.productId,
        name: pending.productName,
        price: Number(pending.price),
        quantity,
        color,
        size,
      };
      session.cart.push(added);
    }

    session.pendingItem = undefined;
    if (session.draftOrder.name && session.draftOrder.phone && session.draftOrder.address) {
      session.stage = ChatStage.CONFIRMING_ORDER;
    } else {
      session.stage = ChatStage.COLLECTING_USER_INFO;
    }
    return added;
  }

  /** Applies the intent to the session (cart, checkout, orders) and builds the prompt for the reply. */
  private async handleSessionAndContext(
    tenantId: string,
    userMessage: string,
    intentResult: IntentResult,
    session: UserSessionState,
    conversationId: string,
  ): Promise<{
    systemContext: string;
    products?: ProductItem[];
    orderSummary?: OrderSummaryResult | null;
    updatedSession: UserSessionState;
    metadata?: Record<string, any>;
  }> {
    const { intent, extracted_query, extracted_info } = intentResult;
    let products: ProductItem[] | undefined = undefined;
    let orderSummary: OrderSummaryResult | null | undefined = undefined;
    const variantNotices: string[] = [];
    let productNotFound: string | null = null;
    let addedItem: CartItem | null = null;

    // Values from before this turn, used to steer the reply
    const prevLastAction = session.lastAction ?? null;
    const prevLastViewedProduct = session.lastViewedProduct ?? null;
    const prevLastBotMessage = session.lastBotMessage ?? null;
    const isDrift = intent === IntentType.CHIT_CHAT || intent === IntentType.UNKNOWN;

    const searchFilters: ProductSearchFilters | undefined =
      extracted_info?.brand || extracted_info?.targetGender || extracted_info?.categoryType
        ? {
            brand: extracted_info.brand ?? null,
            targetGender: extracted_info.targetGender ?? null,
            categoryType: extracted_info.categoryType ?? null,
          }
        : undefined;

    // Is the customer answering the color/size/quantity question for the pending item?
    const pending = session.pendingItem;
    const hasVariantValues = !!(extracted_info?.color || extracted_info?.size || extracted_info?.quantity);
    const fillsPending =
      !!pending &&
      intent !== IntentType.CANCEL_ORDER &&
      intent !== IntentType.COLLECT_INFO &&
      ((intent === IntentType.ADD_TO_CART &&
        (!extracted_query || isSameProduct(extracted_query, pending.productName))) ||
        (!isDrift && hasVariantValues && !extracted_query));

    // Move the session forward based on the intent and the current stage
    if (intent === IntentType.CANCEL_ORDER) {
      session.stage = ChatStage.IDLE;
      session.cart = [];
      session.draftOrder = {};
      session.pendingItem = undefined;
      session.lastAction = undefined;
      session.lastViewedProduct = undefined;
      session.lastBotMessage = undefined;
      await this.redisService.clearSessionState(tenantId, conversationId);
    } else if (fillsPending && pending) {
      // Customer is answering a color/size/quantity question ("Red, size L")
      variantNotices.push(...applySlotValues(pending, extracted_info));
      addedItem = this.completePendingItem(session);
    } else if (intent === IntentType.ADD_TO_CART) {
      // New item: find the product, then use any color/size/quantity already given
      const searchTarget = extracted_query || session.lastViewedProduct?.name || userMessage;
      const [product] = await this.storeProvider.getProductList(
        tenantId,
        searchTarget,
        1,
        searchFilters,
      );

      if (!product) {
        productNotFound = searchTarget;
      } else if (!product.inStock) {
        variantNotices.push(`${product.name} is currently out of stock.`);
        session.lastViewedProduct = { id: product.id, name: product.name };
      } else {
        const item: PendingItem = {
          productId: product.id,
          productName: product.name,
          price: Number(product.price),
          stock: product.stock,
          availableColors: product.colors ?? [],
          availableSizes: product.sizes ?? [],
          selectedColor: null,
          selectedSize: null,
          quantity: null,
        };
        variantNotices.push(...applySlotValues(item, extracted_info));
        session.pendingItem = item;
        session.lastViewedProduct = { id: product.id, name: product.name };
        addedItem = this.completePendingItem(session);
      }
    } else if (
      session.stage === ChatStage.COLLECTING_USER_INFO ||
      intent === IntentType.COLLECT_INFO
    ) {
      if (extracted_info) {
        if (extracted_info.name && !session.draftOrder.name) {
          session.draftOrder.name = extracted_info.name;
        }
        if (extracted_info.phone) {
          session.draftOrder.phone = extracted_info.phone;
        }
        if (extracted_info.address) {
          session.draftOrder.address = extracted_info.address;
        }
      }

      // Got name, phone and address, so ask for the final confirmation
      if (
        !session.pendingItem &&
        session.cart.length > 0 &&
        session.draftOrder.name &&
        session.draftOrder.phone &&
        session.draftOrder.address
      ) {
        session.stage = ChatStage.CONFIRMING_ORDER;
      }
    } else if (
      session.stage === ChatStage.CONFIRMING_ORDER &&
      intent === IntentType.CONFIRM_ORDER
    ) {
      // Customer said yes: save the order and start a fresh session
      const orderNumber = `ORD-${Math.floor(10000 + Math.random() * 90000)}`;
      const totalAmount = session.cart.reduce((sum, item) => sum + item.price * item.quantity, 0);

      orderSummary = {
        orderNumber,
        status: 'accepted',
        customerName: session.draftOrder.name || 'Valued Customer',
        shippingAddress: `${session.draftOrder.address} (Phone: ${session.draftOrder.phone || 'N/A'})`,
        items: session.cart.map((c, i) => ({
          id: c.productId || `item-${i + 1}`,
          name: c.name,
          color: c.color ?? null,
          size: c.size ?? null,
          quantity: c.quantity,
          price: c.price,
        })),
        totalAmount,
        orderDate: new Date().toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
      };

      await this.ordersService.create({
        tenantId,
        orderNumber,
        status: 'accepted',
        customer: session.draftOrder,
        cart: session.cart,
        totalAmount,
      });

      await this.redisService.clearSessionState(tenantId, conversationId);
      session = {
        stage: ChatStage.IDLE,
        cart: [],
        draftOrder: {},
      };
    }

    // Look up products or orders for browsing and order-status questions
    if (intent === IntentType.GENERAL_CATALOG_QUERY) {
      products = await this.storeProvider.getProductList(tenantId, undefined, 4, searchFilters);
    } else if (intent === IntentType.QUERY_PRODUCT) {
      const searchQuery = extracted_query || session.pendingItem?.productName || userMessage;
      products = await this.storeProvider.getProductList(tenantId, searchQuery, 4, searchFilters);
      if (products.length > 0 && !session.pendingItem) {
        session.lastViewedProduct = { id: products[0].id, name: products[0].name };
      }
    } else if (intent === IntentType.CHECK_ORDER) {
      const orderQuery = extracted_query || this.extractOrderNumber(userMessage);
      orderSummary = orderQuery ? await this.storeProvider.getOrderSummary(tenantId, orderQuery) : null;
    }

    // Small talk shouldn't replace what we were last doing
    if (!isDrift && intent !== IntentType.CONFIRM_ORDER && intent !== IntentType.CANCEL_ORDER) {
      session.lastAction = intent;
    }
    if (intent === IntentType.ADD_TO_CART && session.cart.length > 0) {
      const last = session.cart[session.cart.length - 1];
      session.lastViewedProduct = { id: last.productId, name: last.name };
    }
    if (session.stage === ChatStage.IDLE && session.cart.length === 0 && intent === IntentType.CONFIRM_ORDER) {
      session.lastViewedProduct = undefined;
      session.lastAction = undefined;
    }

    // Save the session unless it's empty again
    if (this.shouldPersistSession(session)) {
      await this.redisService.setSessionState(tenantId, conversationId, session);
    }

    // Build the prompt for the reply model
    const systemContext = buildStageAwareSystemPrompt({
      intent,
      session,
      products,
      orderSummary,
      searchQuery: extracted_query,
      lastAction: prevLastAction,
      lastViewedProduct: prevLastViewedProduct ?? session.lastViewedProduct ?? null,
      lastBotMessage: prevLastBotMessage,
      variantNotices,
      productNotFound,
      addedItem,
    });

    return {
      systemContext,
      products,
      orderSummary,
      updatedSession: session,
      metadata: { intent, stage: session.stage },
    };
  }

  private shouldPersistSession(session: UserSessionState): boolean {
    return (
      session.stage !== ChatStage.IDLE ||
      session.cart.length > 0 ||
      !!session.pendingItem ||
      !!session.lastViewedProduct ||
      !!session.lastAction
    );
  }

  private extractOrderNumber(text: string): string | null {
    const match = text.match(/#?([0-9]{4,8})/);
    return match ? match[1] : null;
  }
}
