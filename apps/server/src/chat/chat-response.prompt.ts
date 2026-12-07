import {
  CartItem,
  ChatStage,
  UserSessionState,
  missingSlots,
  variantLabel,
} from '../redis/session-state';
import { IntentType } from './intent.service';
import { OrderSummaryResult, ProductItem } from '../products/interfaces/store-provider.interface';

import { ENGLISH_ONLY_INSTRUCTION } from './language-policy';

export { ENGLISH_ONLY_INSTRUCTION };

export const NO_DEAD_END_INSTRUCTION =
  'NEVER end a response with a passive statement that leaves the user wondering what to do next. Every reply must conclude with a clear, friendly question or next-step instruction guiding them forward in the shopping flow.';

export interface PromptContextParams {
  intent: IntentType;
  session: UserSessionState;
  products?: ProductItem[];
  orderSummary?: OrderSummaryResult | null;
  searchQuery?: string | null;
  /** Last meaningful intent before this turn (what the bot was doing). */
  lastAction?: string | null;
  /** Product the customer was last exploring. */
  lastViewedProduct?: { id?: string; name: string } | null;
  /** Last assistant reply, truncated. */
  lastBotMessage?: string | null;
  /** Validation feedback when the user picked an unavailable color/size/qty. */
  variantNotices?: string[];
  /** Search term when an ADD_TO_CART lookup returned 0 products. */
  productNotFound?: string | null;
  /** Item that just finished slot-filling and was pushed to the cart this turn. */
  addedItem?: CartItem | null;
}

function formatCartLine(c: CartItem): string {
  const variant = variantLabel(c);
  return `${c.quantity}x ${c.name}${variant ? ` (${variant})` : ''}`;
}

/**
 * Shows search results to someone who is browsing in the middle of checkout.
 * Without this the reply model never sees the results.
 */
function buildBrowsingBlock(
  intent: IntentType,
  products?: ProductItem[],
  searchQuery?: string | null,
): string {
  const browsing = intent === IntentType.QUERY_PRODUCT || intent === IntentType.GENERAL_CATALOG_QUERY;
  if (!browsing) return '';

  if (!products || products.length === 0) {
    return `\n\nCUSTOMER IS BROWSING MID-CHECKOUT:
No matching products found for "${searchQuery || 'requested item'}".
BROWSING INSTRUCTIONS:
1. Politely let them know no exact match was found while reassuring them their cart is safe.
2. Ask if they would like to try another brand/category or proceed to checkout with their current cart.`;
  }

  const list = products
    .map((p, i) => {
      const colors = p.colors && p.colors.length > 0 ? ` | Colors: ${p.colors.join(', ')}` : '';
      const sizes = p.sizes && p.sizes.length > 0 ? ` | Sizes: ${p.sizes.join(', ')}` : '';
      return `${i + 1}. ${p.name} - $${p.price} (${p.inStock ? 'In Stock' : 'Out of Stock'})${colors}${sizes}`;
    })
    .join('\n');

  return `\n\nCUSTOMER IS BROWSING MID-CHECKOUT:
Products matching their request:
${list}

BROWSING INSTRUCTIONS:
1. Briefly present these items (name, price, available colors and sizes).
2. Reassure them that their cart and checkout progress are kept.
3. End by asking which item they like (with color, size, and quantity to add it) or if they would like to continue to checkout now.`;
}

function buildSteeringBlock(params: PromptContextParams): string {
  const { session, lastAction, lastViewedProduct, lastBotMessage } = params;
  const { stage, cart, draftOrder, pendingItem } = session;
  const product =
    pendingItem?.productName || lastViewedProduct?.name || cart[cart.length - 1]?.name || null;

  const pendingCart = cart.length > 0 ? cart.map(formatCartLine).join(', ') : 'empty';
  const context = [
    `- Current stage: ${stage}`,
    `- Last action: ${lastAction || 'none'}`,
    `- Product being explored: ${product || 'none'}`,
    `- Pending cart: ${pendingCart}`,
    pendingItem
      ? `- Configuring item: ${pendingItem.productName} (missing: ${missingSlots(pendingItem).join(', ') || 'none'})`
      : null,
    lastBotMessage ? `- Your previous message (lastBotMessage): "${lastBotMessage}"` : null,
  ]
    .filter(Boolean)
    .join('\n');

  let stageRule: string;
  if (stage === ChatStage.CONFIRMING_ORDER) {
    stageRule = `Order confirmation is pending. After your short acknowledgement, ask whether they want to proceed with the order confirmation or make changes. Remind them to reply "Yes" to confirm.`;
  } else if (stage === ChatStage.COLLECTING_USER_INFO) {
    const missing: string[] = [];
    if (!draftOrder.name) missing.push('Full Name');
    if (!draftOrder.phone) missing.push('Phone Number');
    if (!draftOrder.address) missing.push('Shipping Address');
    stageRule = `Checkout details are incomplete. After your short acknowledgement, state clearly which specific field is still missing: ${missing.join(', ') || 'none'}, and ask for it (or ask if they want to keep browsing).`;
  } else if (stage === ChatStage.SELECTING_VARIANT && pendingItem) {
    const missing = missingSlots(pendingItem);
    const colorOpts =
      pendingItem.availableColors.length > 0
        ? `Available colors: ${pendingItem.availableColors.join(', ')}.`
        : '';
    const sizeOpts =
      pendingItem.availableSizes.length > 0
        ? `Available sizes: ${pendingItem.availableSizes.join(', ')}.`
        : '';
    stageRule = `The customer is configuring "${pendingItem.productName}" before it can be added to the cart. Still needed: ${missing.join(', ')}. ${colorOpts} ${sizeOpts} After your brief 1-sentence acknowledgement, immediately steer them back to choosing the remaining options (${missing.join(', ')}) for "${pendingItem.productName}". Do NOT ask for shipping or contact details yet.`;
  } else if (lastAction === IntentType.ADD_TO_CART || (cart.length > 0 && !product)) {
    stageRule = `The customer picked an item${product ? ` ("${product}")` : ''}. Keep it in mind, acknowledge their message, then ask how many they want (e.g. "By the way, how many ${product || '[Product Name]'} would you like to add to your cart (for example 1 or 2)?").`;
  } else if (
    product &&
    (lastAction === IntentType.QUERY_PRODUCT ||
      lastAction === IntentType.GENERAL_CATALOG_QUERY ||
      lastAction === IntentType.CHIT_CHAT ||
      !lastAction)
  ) {
    stageRule = `The customer was browsing "${product}". Do NOT reset the product search. React warmly in one short phrase, then bridge back to that product (offer sizes, colours or more options), e.g. "Of course! Would you like to see more sizes and colours for the ${product} you were looking at?"
If the message is a totally empty fragment (e.g. "umm", "hmm"), gently ask: "Sure! What kind of apparel are you interested in? I can look for more ${product} options or other brands."`;
  } else {
    stageRule = `No active product context. React in one short phrase, then ask what kind of product they are interested in, or offer to show the catalog.`;
  }

  return `\n\nCONVERSATION STEERING (the customer sent a fragment, filler, banter or off-topic remark):
${context}

RULES:
1. Acknowledge the customer's off-topic input briefly and politely in ONE friendly sentence. Never lecture or ignore it.
2. IMMEDIATELY steer them back to completing the current stage using the pending context and your previous message above. ALWAYS end by re-anchoring to the current goal below. Never leave the customer without a next step.
3. Do NOT reset, forget or restart the current context (stage, cart, product, draft order). Do NOT invent products.
4. Keep it to 1-3 short sentences in a natural, polite, conversational English tone; never sound robotic.
5. ${stageRule}`;
}

export function buildStageAwareSystemPrompt(params: PromptContextParams): string {
  const {
    intent,
    session,
    products,
    orderSummary,
    searchQuery,
    variantNotices,
    productNotFound,
    addedItem,
  } = params;
  const { stage, cart, draftOrder, pendingItem } = session;
  const isDrift = intent === IntentType.CHIT_CHAT || intent === IntentType.UNKNOWN;
  const steering = isDrift ? buildSteeringBlock(params) : '';

  const languageInstruction = `\n\nLANGUAGE, TONE & NEXT-STEP CONTINUITY RULES:
- ${ENGLISH_ONLY_INSTRUCTION}
- ${NO_DEAD_END_INSTRUCTION}
- Tone: natural, friendly, and concise.
- Retain exact product names, IDs, numbers, and prices.`;

  const formatInstruction = `\n\nOUTPUT FORMAT (channel-agnostic, applies to Telegram, Viber and Messenger):
- Reply with ONE single message in plain text. No HTML, no tables, no headings, no bold/italic markers (**, __, #).
- For product lists use one line per item: "- Name - $Price (In Stock / Out of Stock)", with a blank line between sections.
- Never repeat the same list or information twice in a reply.
- When listing products, end with one short line asking which item they like (or which color, size, and quantity they want to order).`;

  let prompt = `You are a helpful and efficient E-Commerce AI Assistant.
Current Chat Stage: ${stage}`;

  // Waiting for the final yes/no
  if (stage === ChatStage.CONFIRMING_ORDER) {
    const cartSummary =
      cart.length > 0
        ? cart
            .map((c) => {
              const variant = variantLabel(c);
              return `- ${c.name}${variant ? ` (${variant})` : ''} (Qty: ${c.quantity}) - $${(c.price * c.quantity).toFixed(2)}`;
            })
            .join('\n')
        : '- (no items)';
    const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const addedNotice = addedItem
      ? `\nNewly Added to Cart: ${formatCartLine(addedItem)} - $${(addedItem.price * addedItem.quantity).toFixed(2)}`
      : '';

    prompt += `\n\nORDER CONFIRMATION STAGE:${addedNotice}
All customer details have been collected:
- Recipient Name: ${draftOrder.name || 'Provided'}
- Phone: ${draftOrder.phone || 'Provided'}
- Shipping Address: ${draftOrder.address || 'Provided'}

Order Items:
${cartSummary}
Total Amount: $${total.toFixed(2)}

INSTRUCTIONS:
1. ${addedItem ? `Confirm ${formatCartLine(addedItem)} was added to their cart, then present` : 'Present'} the full order summary concisely (including selected color, size, and quantity for each item).
2. Explicitly ask for the customer's final confirmation to place the order (e.g. "Reply 'Yes' to confirm and place your order, or let me know if you would like to edit anything.").
3. Do NOT ask for name, phone, or address again as they are already provided.
4. The order has NOT been placed yet. NEVER say or imply the order is placed, confirmed, submitted or shipped, even if the customer said "yes" — only the system places orders. If the customer seems to agree, ask them to reply "Yes" once more to confirm.`;

    prompt +=
      buildBrowsingBlock(intent, products, searchQuery) +
      steering +
      formatInstruction +
      languageInstruction;
    return prompt;
  }

  // Asking for color, size and quantity
  if (stage === ChatStage.SELECTING_VARIANT && pendingItem) {
    const missing = missingSlots(pendingItem);
    const chosen: string[] = [];
    if (pendingItem.selectedColor) chosen.push(`Color: ${pendingItem.selectedColor}`);
    if (pendingItem.selectedSize) chosen.push(`Size: ${pendingItem.selectedSize}`);
    if (pendingItem.quantity) chosen.push(`Quantity: ${pendingItem.quantity}`);

    prompt += `\n\nVARIANT SELECTION (SLOT-FILLING) STAGE:
Product Selected: ${pendingItem.productName} ($${pendingItem.price.toFixed(2)})
Available Colors: ${pendingItem.availableColors.length > 0 ? pendingItem.availableColors.join(', ') : 'Standard'}
Available Sizes: ${pendingItem.availableSizes.length > 0 ? pendingItem.availableSizes.join(', ') : 'Standard'}
Already Selected Slots: ${chosen.length > 0 ? chosen.join(', ') : 'None yet'}
Missing Required Slots: ${missing.join(', ')}`;

    if (variantNotices && variantNotices.length > 0) {
      prompt += `\nValidation Feedback: ${variantNotices.join(' ')}`;
    }

    prompt += `\n
INSTRUCTIONS:
1. ${variantNotices && variantNotices.length > 0 ? 'Politely inform the customer about the unavailable option(s) noted in Validation Feedback above and list the valid available options.' : 'Acknowledge the product and any options the customer has already chosen.'}
2. Explicitly state and ask ONLY for the Missing Required Slots (${missing.join(', ')}), listing the valid choices from the database (${missing.includes('color') ? `Colors: ${pendingItem.availableColors.join(', ')}` : ''}${missing.includes('color') && missing.includes('size') ? '; ' : ''}${missing.includes('size') ? `Sizes: ${pendingItem.availableSizes.join(', ')}` : ''}).
3. Do NOT ask for the customer's name, phone number, or shipping address yet — variant selection must finish first.
4. End with a clear, friendly question asking for the missing option(s) in 1-2 concise sentences.`;

    prompt +=
      buildBrowsingBlock(intent, products, searchQuery) +
      steering +
      formatInstruction +
      languageInstruction;
    return prompt;
  }

  // Item added to cart OR collecting name, phone and address
  if (stage === ChatStage.COLLECTING_USER_INFO) {
    const missing: string[] = [];
    if (!draftOrder.name) missing.push('Full Name');
    if (!draftOrder.phone) missing.push('Phone Number');
    if (!draftOrder.address) missing.push('Shipping Address');

    const provided: string[] = [];
    if (draftOrder.name) provided.push(`Name: ${draftOrder.name}`);
    if (draftOrder.phone) provided.push(`Phone: ${draftOrder.phone}`);
    if (draftOrder.address) provided.push(`Address: ${draftOrder.address}`);

    const cartTotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const cartCount = cart.reduce((sum, item) => sum + item.quantity, 0);
    const addedSubtotal = addedItem ? (addedItem.price * addedItem.quantity).toFixed(2) : null;
    const addedLine = addedItem
      ? `\nNewly Added to Cart: ${formatCartLine(addedItem)} (Item Subtotal: $${addedSubtotal})`
      : '';

    const instructions = addedItem
      ? `INSTRUCTIONS (POST ADD-TO-CART NEXT-STEP GUIDANCE):
1. Clearly confirm that ${formatCartLine(addedItem)} ($${addedSubtotal}) has been added to their cart (Cart Summary: ${cartCount} item(s), Subtotal: $${cartTotal.toFixed(2)}).
2. Immediately prompt the customer with TWO clear next-step options: either checkout now (by providing their ${missing.join(', ')}) OR keep browsing / continue shopping for more items.
3. Example phrasing: "I've added ${formatCartLine(addedItem)} ($${addedSubtotal}) to your cart. Would you like to checkout now, or keep browsing for anything else? If you're ready to order, please share your ${missing.join(', ').toLowerCase()}."
4. Keep the reply concise, warm, and never end without asking what they want to do next.`
      : `INSTRUCTIONS:
1. Acknowledge any newly provided details briefly.
2. Explicitly list and ask ONLY for the missing fields (${missing.join(', ')}) needed to generate their order summary.
3. End with a clear, polite question asking for those missing details (keep it concise and free of long prose).`;

    prompt += `\n\nCOLLECTING USER INFO STAGE:${addedLine}
Cart Items: ${cart.length > 0 ? cart.map(formatCartLine).join(', ') : 'None'}
Cart Summary: ${cartCount} item(s) | Subtotal: $${cartTotal.toFixed(2)}
${provided.length > 0 ? `Already collected: ${provided.join(', ')}` : 'No details collected yet.'}
Missing required fields: ${missing.length > 0 ? missing.join(', ') : 'None'}

${instructions}`;

    prompt +=
      buildBrowsingBlock(intent, products, searchQuery) +
      steering +
      formatInstruction +
      languageInstruction;
    return prompt;
  }

  // Nothing in progress: answer based on the intent
  if (intent === IntentType.ADD_TO_CART && (productNotFound || (variantNotices && variantNotices.length > 0))) {
    prompt += `\n\nPRODUCT UNAVAILABLE:
${productNotFound ? `No matching product found in catalog for "${productNotFound}".` : variantNotices?.join(' ')}
INSTRUCTIONS:
1. Politely let the customer know the item is unavailable or could not be found.
2. End with a clear question offering to show available alternatives from the catalog or asking what category/brand they would like to browse.`;
    prompt += formatInstruction + languageInstruction;
    return prompt;
  }

  switch (intent) {
    case IntentType.GENERAL_CATALOG_QUERY: {
      let catalogText = 'Our store offers a curated selection of premium apparel including pants, shorts, t-shirts, hoodies, jackets, and dresses.';
      if (products && products.length > 0) {
        catalogText = products
          .map((p, i) => {
            const colors = p.colors && p.colors.length > 0 ? ` | Colors: ${p.colors.join(', ')}` : '';
            const sizes = p.sizes && p.sizes.length > 0 ? ` | Sizes: ${p.sizes.join(', ')}` : '';
            return `${i + 1}. ${p.name} - $${p.price} (${p.inStock ? 'In Stock' : 'Out of Stock'})${colors}${sizes}`;
          })
          .join('\n');
      }

      prompt += `\n\nGENERAL CATALOG QUERY:
Available Products in Store:
${catalogText}

INSTRUCTIONS:
1. Briefly showcase the top available items with names and prices.
2. End by asking which item they like, or if they want to check available colors and sizes for a specific one.
3. Keep the reply friendly, welcoming, and concise.`;
      break;
    }

    case IntentType.QUERY_PRODUCT: {
      if (products && products.length > 0) {
        const productList = products
          .map(
            (p, idx) =>
              `${idx + 1}. Product: "${p.name}"\n   Price: $${p.price}\n   Stock: ${p.inStock ? 'In Stock' : 'Out of Stock'}\n   Colors: ${p.colors && p.colors.length > 0 ? p.colors.join(', ') : 'N/A'}\n   Sizes: ${p.sizes && p.sizes.length > 0 ? p.sizes.join(', ') : 'N/A'}\n   Description: ${p.description || 'N/A'}\n   Attributes: ${JSON.stringify(p.attributes || {})}`,
          )
          .join('\n\n');

        prompt += `\n\nRELEVANT PRODUCTS FOUND:
${productList}

INSTRUCTIONS:
1. Return item details (Name, Price, Stock Status, Available Colors, and Available Sizes).
2. Highlight key features in 1-2 friendly sentences.
3. End by asking which item they like (or if they want to check colors/sizes for a specific one, or which color, size, and quantity they would like to add to their cart).`;
      } else {
        prompt += `\n\nNO MATCHING PRODUCTS FOUND for query "${searchQuery || 'requested item'}".
INSTRUCTIONS:
1. Politely let the customer know we couldn't find an exact match in our catalog.
2. End by asking what alternative category, brand, or style they would like to look for instead.`;
      }
      break;
    }

    case IntentType.CHECK_ORDER: {
      if (orderSummary) {
        const itemsList = (orderSummary.items || [])
          .map((item, idx) => {
            const variant = variantLabel(item);
            return `${idx + 1}. ${item.name}${variant ? ` (${variant})` : ''} (Qty: ${item.quantity}) - $${(item.price * item.quantity).toFixed(2)}`;
          })
          .join('\n');

        prompt += `\n\nORDER SUMMARY DETAILS FOR #${orderSummary.orderNumber}:
Status: ${orderSummary.status.toUpperCase()}
Customer Name: ${orderSummary.customerName || 'Valued Customer'}
Shipping Address: ${orderSummary.shippingAddress || 'N/A'}
Order Date: ${orderSummary.orderDate || 'Recent'}
Items:
${itemsList}
Total Amount: $${orderSummary.totalAmount.toFixed(2)}

INSTRUCTIONS:
1. Provide a reassuring and clear status update for order #${orderSummary.orderNumber}.
2. Confirm the order status (${orderSummary.status}), recipient name, address, and total amount.
3. End by asking if they need help finding anything else or checking another order today.`;
      } else {
        prompt += `\n\nNo order record was found for ID "${searchQuery || 'provided ID'}".
INSTRUCTIONS:
1. Politely let the customer know that order ID was not found.
2. End by asking them to double-check and reply with their order number, or ask if they would like to browse our catalog instead.`;
      }
      break;
    }

    case IntentType.CANCEL_ORDER: {
      prompt += `\n\nORDER CANCELLED:
The current draft order process has been cancelled and reset.
INSTRUCTIONS:
1. Confirm politely that the order has been cancelled and the cart is reset.
2. End by asking if they need help finding anything else today.`;
      break;
    }

    case IntentType.CONFIRM_ORDER: {
      if (orderSummary) {
        prompt += `\n\nORDER PLACED SUCCESSFULLY:
Order Number: #${orderSummary.orderNumber}
Total: $${orderSummary.totalAmount.toFixed(2)}
Customer: ${orderSummary.customerName}
Address: ${orderSummary.shippingAddress}

INSTRUCTIONS:
1. Thank the customer enthusiastically for their purchase!
2. Confirm their order has been placed with Order ID #${orderSummary.orderNumber} and state that they will receive shipping updates shortly.
3. End by asking if they need help finding anything else today.`;
      } else {
        prompt += `\n\nORDER CONFIRMATION:
Acknowledge the order placement warmly, confirm order details, and end by asking if they need help finding anything else today.`;
      }
      break;
    }

    case IntentType.GREETING: {
      prompt += `\n\nCUSTOMER GREETING:
INSTRUCTIONS:
Respond warmly and introduce yourself as the AI store assistant in 1-2 short sentences, and end by asking what kind of apparel they are looking for today (or if they would like to see the catalog or check an order).`;
      break;
    }

    case IntentType.CHIT_CHAT:
    case IntentType.UNKNOWN:
    default: {
      prompt += `\n\nGENERAL QUERY:
INSTRUCTIONS:
Respond politely, acknowledge their message, and let them know you can assist with product search, cart orders, and order status updates.`;
      prompt += steering || buildSteeringBlock(params);
      break;
    }
  }

  prompt += formatInstruction + languageInstruction;
  return prompt;
}
