import { Injectable } from '@nestjs/common';
import { Conversation, Message, SenderType } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { RedisChatMessageHistory } from '../redis/redis-chat-history';
import {
  ConversationEventsService,
  ConversationSummary,
  MessageView,
} from './conversation-events.service';

export interface CustomerProfile {
  customerName?: string | null;
  username?: string | null;
}

export interface NewMessage {
  senderType: SenderType;
  content: string;
  metadata?: Record<string, any>;
}

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly events: ConversationEventsService,
  ) {}

  /** Makes sure the tenant and conversation rows exist and updates the customer's name. */
  async ensureConversation(tenantId: string, chatId: string, profile: CustomerProfile = {}) {
    await this.prisma.tenant.upsert({
      where: { id: tenantId },
      update: {},
      create: { id: tenantId, name: 'Default Store' },
    });

    const profileData = {
      ...(profile.customerName ? { customerName: profile.customerName } : {}),
      ...(profile.username ? { username: profile.username } : {}),
    };

    return this.prisma.conversation.upsert({
      where: { id: chatId },
      update: profileData,
      create: { id: chatId, tenantId, externalUserId: chatId, ...profileData },
    });
  }

  /** Checks Redis first. If the flag isn't there, reads it from Postgres and saves it back to Redis. */
  async isHumanMode(tenantId: string, chatId: string): Promise<boolean> {
    const session = await this.redis.getSessionState(tenantId, chatId);
    if (typeof session.isHumanMode === 'boolean') return session.isHumanMode;

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: chatId },
      select: { isHumanMode: true },
    });
    const isHumanMode = conversation?.isHumanMode ?? false;
    if (isHumanMode) {
      await this.redis.setSessionState(tenantId, chatId, { ...session, isHumanMode });
    }
    return isHumanMode;
  }

  /** Switches a chat between AI and human mode in Redis and Postgres. */
  async setHumanMode(tenantId: string, chatId: string, isHumanMode: boolean) {
    await this.ensureConversation(tenantId, chatId);

    const conversation = await this.prisma.conversation.update({
      where: { id: chatId },
      data: { isHumanMode },
    });

    const session = await this.redis.getSessionState(tenantId, chatId);
    await this.redis.setSessionState(tenantId, chatId, { ...session, isHumanMode });

    if (!isHumanMode) {
      // Clear the cached history so it's rebuilt from Postgres, including what the human wrote.
      await new RedisChatMessageHistory({
        tenantId,
        conversationId: chatId,
        redisService: this.redis,
      }).clear();
    }

    this.events.publish({ type: 'mode', conversationId: chatId, isHumanMode });
    return this.toSummary(conversation);
  }

  /** Saves messages in order, updates the chat preview and unread count, and pushes them to the dashboard. */
  async saveMessages(tenantId: string, chatId: string, messages: NewMessage[]) {
    await this.ensureConversation(tenantId, chatId);

    // Space timestamps 1ms apart so a batch keeps its order when sorted by createdAt.
    const baseTime = Date.now();
    const saved: Message[] = [];
    for (const [index, m] of messages.entries()) {
      saved.push(
        await this.prisma.message.create({
          data: {
            conversationId: chatId,
            senderType: m.senderType,
            content: m.content,
            metadata: m.metadata ?? undefined,
            createdAt: new Date(baseTime + index),
          },
        }),
      );
    }

    const last = saved[saved.length - 1];
    const incoming = saved.filter((m) => m.senderType === 'USER').length;
    const conversation = await this.prisma.conversation.update({
      where: { id: chatId },
      data: {
        lastMessageAt: last.createdAt,
        lastMessagePreview: last.content.slice(0, 140),
        ...(incoming > 0 ? { unreadCount: { increment: incoming } } : {}),
      },
    });

    const summary = this.toSummary(conversation);
    for (const m of saved) {
      this.events.publish({ type: 'message', conversation: summary, message: this.toMessageView(m) });
    }
    return saved.map((m) => this.toMessageView(m));
  }

  async list(tenantId: string) {
    const rows = await this.prisma.conversation.findMany({
      where: { tenantId, lastMessageAt: { not: null } },
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
    });
    return rows.map((c) => this.toSummary(c));
  }

  async getMessages(chatId: string, limit = 500) {
    const messages = await this.prisma.message.findMany({
      where: { conversationId: chatId },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return messages.map((m) => this.toMessageView(m));
  }

  async exists(chatId: string): Promise<boolean> {
    return (await this.prisma.conversation.count({ where: { id: chatId } })) > 0;
  }

  async markRead(chatId: string) {
    await this.prisma.conversation.updateMany({ where: { id: chatId }, data: { unreadCount: 0 } });
  }

  private toSummary(c: Conversation): ConversationSummary {
    return {
      id: c.id,
      customerName: c.customerName,
      username: c.username,
      isHumanMode: c.isHumanMode,
      unreadCount: c.unreadCount,
      lastMessageAt: c.lastMessageAt,
      lastMessagePreview: c.lastMessagePreview,
    };
  }

  private toMessageView(m: Message): MessageView {
    return {
      id: m.id,
      conversationId: m.conversationId,
      senderType: m.senderType,
      content: m.content,
      createdAt: m.createdAt,
    };
  }
}
