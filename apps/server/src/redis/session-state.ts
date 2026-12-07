export enum ChatStage {
  IDLE = 'IDLE',
  /** A product is chosen; waiting for color, size and quantity. */
  SELECTING_VARIANT = 'SELECTING_VARIANT',
  COLLECTING_USER_INFO = 'COLLECTING_USER_INFO',
  CONFIRMING_ORDER = 'CONFIRMING_ORDER',
}

export interface CartItem {
  productId: string;
  name: string;
  price: number;
  quantity: number;
  color?: string | null;
  size?: string | null;
}

/** An item still missing color, size or quantity, so it isn't in the cart yet. */
export interface PendingItem {
  productId: string;
  productName: string;
  price: number;
  stock?: number;
  availableColors: string[];
  availableSizes: string[];
  selectedColor?: string | null;
  selectedSize?: string | null;
  quantity?: number | null;
}

export interface DraftOrder {
  name?: string;
  phone?: string;
  address?: string;
}

export interface UserSessionState {
  stage: ChatStage;
  cart: CartItem[];
  draftOrder: DraftOrder;
  /** The item the customer is currently picking options for. */
  pendingItem?: PendingItem;
  /** True while an admin is replying by hand; the AI stays out of it. */
  isHumanMode?: boolean;
  /** Last real intent (not small talk), used to steer back after a tangent. */
  lastAction?: string;
  /** Last product the customer looked at. */
  lastViewedProduct?: { id?: string; name: string };
  /** Our last reply, cut to 300 characters. */
  lastBotMessage?: string;
  lastUpdated?: number;
}

/** What the pending item still needs before it can go in the cart. */
export function missingSlots(p: PendingItem): Array<'color' | 'size' | 'quantity'> {
  const missing: Array<'color' | 'size' | 'quantity'> = [];
  if (p.availableColors.length > 0 && !p.selectedColor) missing.push('color');
  if (p.availableSizes.length > 0 && !p.selectedSize) missing.push('size');
  if (!p.quantity) missing.push('quantity');
  return missing;
}

/** Text like "Red, Size L" for a cart line. */
export function variantLabel(item: { color?: string | null; size?: string | null }): string {
  return [item.color, item.size ? `Size ${item.size}` : null].filter(Boolean).join(', ');
}
