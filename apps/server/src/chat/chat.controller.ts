import { Body, Controller, HttpCode, HttpStatus, Post, Logger } from '@nestjs/common';
import { ChatService, ChatResponse } from './chat.service';
import { ChatRequestDto } from './dto/chat-request.dto';
import { randomUUID } from 'crypto';

@Controller('api')
export class ChatController {
  private readonly logger = new Logger(ChatController.name);

  constructor(private readonly chatService: ChatService) {}

  /** POST /api/chat. Returns the reply in the response body. */
  @Post('chat')
  @HttpCode(HttpStatus.OK)
  async handleChat(@Body() dto: ChatRequestDto): Promise<ChatResponse> {
    try {
      return await this.chatService.processMessage(
        dto.tenantId,
        dto.message,
        dto.conversationId,
      );
    } catch (error) {
      this.logger.warn(`Unhandled controller error in handleChat: ${error.message}`);
      return {
        conversationId: dto.conversationId || randomUUID(),
        intent: 'UNKNOWN' as any,
        confidence: 0.0,
        reply:
          "Hello! I am your AI store assistant. I'm currently having trouble connecting to all catalog systems, but I'm here to assist you. How can I help today?",
        products: [],
        suggestedProducts: [],
        orderSummary: null,
      };
    }
  }

  // Same endpoint under /api/v1
  @Post('v1/chat')
  @HttpCode(HttpStatus.OK)
  async handleChatV1(@Body() dto: ChatRequestDto): Promise<ChatResponse> {
    return await this.handleChat(dto);
  }

}
