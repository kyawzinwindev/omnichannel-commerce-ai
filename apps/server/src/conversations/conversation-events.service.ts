import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';

export interface ConversationSummary {
  id: string;
  customerName: string | null;
  username: string | null;
  isHumanMode: boolean;
  unreadCount: number;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
}

export interface MessageView {
  id: string;
  conversationId: string;
  senderType: 'USER' | 'ASSISTANT' | 'AGENT' | 'SYSTEM';
  content: string;
  createdAt: Date;
}

export type ConversationEvent =
  | { type: 'message'; conversation: ConversationSummary; message: MessageView }
  | { type: 'mode'; conversationId: string; isHumanMode: boolean };

/** Simple in-memory event bus behind the dashboard's live (SSE) feed. */
@Injectable()
export class ConversationEventsService {
  private readonly subject = new Subject<ConversationEvent>();

  get events$(): Observable<ConversationEvent> {
    return this.subject.asObservable();
  }

  publish(event: ConversationEvent): void {
    this.subject.next(event);
  }
}
