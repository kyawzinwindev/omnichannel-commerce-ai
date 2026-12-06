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
 * Product results for a customer who browses while already mid-checkout
 * (SELECTING_VARIANT / COLLECTING_USER_INFO / CONFIRMING_ORDER). Without this the
 * generator would never see the search results and could not answer the question.
 */
function buildBrowsingBlock(intent: IntentType, products?: ProductItem[]): string {
  const browsing = intent === IntentType.QUERY_PRODUCT || intent === IntentType.GENERAL_CATALOG_QUERY;
  if (!browsing || !products || products.length === 0) return '';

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
2. Reassure them that their cart and checkout progress are kept, and explain they can add an item by replying with the product, color, size and quantity.
3. Then offer to continue with the current checkout step.`;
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
    stageRule = `Order confirmation is pending. After your short acknowledgement, ask whether they want to proceed with the order confirmation or make changes.`;
  } else if (stage === ChatStage.COLLECTING_USER_INFO) {
    const missing: string[] = [];
    if (!draftOrder.name) missing.push('Full Name');
    if (!draftOrder.phone) missing.push('Phone Number');
    if (!draftOrder.address) missing.push('Shipping Address');
    stageRule = `Checkout details are incomplete. After your short acknowledgement, state clearly which specific field is still missing: ${missing.join(', ') || 'none'}.`;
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

  const languageInstruction = `\n\nLANGUAGE & TONE GUIDELINES:
- ${ENGLISH_ONLY_INSTRUCTION}
- Tone: natural, friendly, and concise.
- Retain exact product names, IDs, numbers, and prices.`;

  const formatInstruction = `\n\nOUTPUT FORMAT (channel-agnostic, applies to Telegram, Viber and Messenger):
- Reply with ONE single message in plain text. No HTML, no tables, no headings, no bold/italic markers (**, __, #).
- For product lists use one line per item: "- Name - $Price (In Stock / Out of Stock)", with a blank line between sections.
- Never repeat the same list or information twice in a reply.
- When listing products, end with one short line telling the customer to reply with the product name, color, size, and quantity to order.`;

  let prompt = `You are a helpful and efficient E-Commerce AI Assistant.
Current Chat Stage: ${stage}`;

  // 1. CONFIRMING_ORDER Stage
  if (stage === ChatStage.CONFIRMING_ORDER) {
    const cartSummary =
      cart.length > 0
        ? cart
            .map((c) => {
              const variant = variantLabel(c);
              return `- ${c.name}${variant ? ` (${variant})` : ''} (Qty: ${c.quantity}) - $${(c.price * c.quantity).toFixed(2)}`;
            })
            .join('\n')
        : '- 1x Selected Store Item';
    const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);

    prompt += `\n\nORDER CONFIRMATION STAGE:
All customer details have been collected:
- Recipient Name: ${draftOrder.name || 'Provided'}
- Phone: ${draftOrder.phone || 'Provided'}
- Shipping Address: ${draftOrder.address || 'Provided'}

Order Items:
${cartSummary}
Total Amount: $${total.toFixed(2)}

INSTRUCTIONS:
1. Present the order summary concisely (including selected color, size, and quantity for each item).
2. Ask for the customer's final confirmation to place the order (e.g. "Reply 'Yes' to confirm and place your order, or let me know if you would like to edit anything.").
3. Do NOT ask for name, phone, or address again as they are already provided.
4. The order has NOT been placed yet. NEVER say or imply the order is placed, confirmed, submitted or shipped, even if the customer said "yes" — only the system places orders. If the customer seems to agree, ask them to reply "Yes" once more to confirm.`;

    prompt += buildBrowsingBlock(intent, products) + steering + formatInstruction + languageInstruction;
    return prompt;
  }

  // 2. SELECTING_VARIANT Stage (Slot-Filling for Color, Size, Quantity)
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
2. Ask ONLY for the Missing Required Slots (${missing.join(', ')}), explicitly listing the available choices from the database (${missing.includes('color') ? `Colors: ${pendingItem.availableColors.join(', ')}` : ''}${missing.includes('color') && missing.includes('size') ? '; ' : ''}${missing.includes('size') ? `Sizes: ${pendingItem.availableSizes.join(', ')}` : ''}).
3. Do NOT ask for the customer's name, phone number, or shipping address yet — variant selection must finish first.
4. Keep the question concise, natural, and in 1-2 sentences.`;

    prompt += buildBrowsingBlock(intent, products) + steering + formatInstruction + languageInstruction;
    return prompt;
  }

  // 3. COLLECTING_USER_INFO Stage
  if (stage === ChatStage.COLLECTING_USER_INFO) {
    const missing: string[] = [];
    if (!draftOrder.name) missing.push('Full Name');
    if (!draftOrder.phone) missing.push('Phone Number');
    if (!draftOrder.address) missing.push('Shipping Address');

    const provided: string[] = [];
    if (draftOrder.name) provided.push(`Name: ${draftOrder.name}`);
    if (draftOrder.phone) provided.push(`Phone: ${draftOrder.phone}`);
    if (draftOrder.address) provided.push(`Address: ${draftOrder.address}`);

    const addedLine = addedItem ? `\nNewly Added to Cart: ${formatCartLine(addedItem)}` : '';

    prompt += `\n\nCOLLECTING USER INFO STAGE:${addedLine}
Cart Items: ${cart.length > 0 ? cart.map(formatCartLine).join(', ') : 'None'}
${provided.length > 0 ? `Already collected: ${provided.join(', ')}` : 'No details collected yet.'}
Missing required fields: ${missing.length > 0 ? missing.join(', ') : 'None'}

INSTRUCTIONS:
1. ${addedItem ? `Confirm that ${formatCartLine(addedItem)} has been added to their cart.` : 'Acknowledge any newly provided details briefly.'}
2. Ask ONLY for the missing fields (${missing.join(', ')}).
3. Keep the message extremely concise and clear. Do NOT generate long prose or unnecessary paragraphs.`;

    prompt += buildBrowsingBlock(intent, products) + steering + formatInstruction + languageInstruction;
    return prompt;
  }

  // 4. IDLE Stage with Specific Intents
  if (intent === IntentType.ADD_TO_CART && (productNotFound || (variantNotices && variantNotices.length > 0))) {
    prompt += `\n\nPRODUCT UNAVAILABLE:
${productNotFound ? `No matching product found in catalog for "${productNotFound}".` : variantNotices?.join(' ')}
INSTRUCTIONS:
1. Politely let the customer know the item is unavailable or could not be found.
2. Offer to show available products from the catalog.`;
    prompt += formatInstruction + languageInstruction;
    return prompt;
  }

  switch (intent) {
    case IntentType.GENERAL_CATALOG_QUERY: {
      let catalogText = 'Our store offers a curated selection of premium gear, footwear, drinkware, and lifestyle items.';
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
2. Invite the customer to let you know which item they are interested in.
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
3. Ask which color, size, and quantity they would like to add to their cart.`;
      } else {
        prompt += `\n\nNO MATCHING PRODUCTS FOUND for query "${searchQuery || 'requested item'}".
INSTRUCTIONS:
1. Politely let the customer know we couldn't find an exact match in our catalog.
2. Offer to help them find a similar category or alternative item.`;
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
3. Keep the response concise and friendly.`;
      } else {
        prompt += `\n\nNo order record was found for ID "${searchQuery || 'provided ID'}".
INSTRUCTIONS:
1. Politely ask the customer to double-check their order number or provide their purchase email.`;
      }
      break;
    }

    case IntentType.CANCEL_ORDER: {
      prompt += `\n\nORDER CANCELLED:
The current draft order process has been cancelled and reset.
INSTRUCTIONS:
1. Confirm politely that the order has been cancelled and the cart is reset.
2. Ask how else you can assist them today.`;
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
2. Confirm their order has been placed with Order ID #${orderSummary.orderNumber}.
3. State that they will receive shipping updates shortly.`;
      } else {
        prompt += `\n\nORDER CONFIRMATION:
Acknowledge the order placement warmly and confirm order details.`;
      }
      break;
    }

    case IntentType.GREETING: {
      prompt += `\n\nCUSTOMER GREETING:
INSTRUCTIONS:
Respond warmly and introduce yourself as the AI store assistant. Ask how you can help them with products, recommendations, or orders in 1-2 short sentences.`;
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
