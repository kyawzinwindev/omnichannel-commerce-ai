# Omnichannel Commerce AI

A shopping assistant for an apparel store, plus an admin dashboard to run it.

Customers chat with a Telegram bot (or call a REST endpoint). They can ask about products, pick a color, size and quantity, give their shipping details and place a cash-on-delivery order. Store staff use a web dashboard to manage products and orders, and to watch live chats. Staff can switch any chat from AI to human and reply by hand.

## What's in here

- **Chat flow driven by two LLMs on Groq.** `openai/gpt-oss-20b` reads each message and returns JSON: the intent and anything useful it found (product, brand, color, size, quantity, name, phone, address). `openai/gpt-oss-120b` writes the reply. There are no keyword or regex shortcuts. Even "yes" and "no" go to the model, along with the chat's current stage, so "yes" means "place the order" only when an order is waiting for confirmation.
- **Product search that mixes vectors and keywords.** Products have a 384-number embedding (`Xenova/all-MiniLM-L6-v2`, computed locally) stored with `pgvector`. A search runs once by vector distance and once by Postgres full-text match, and the two rankings are merged with Reciprocal Rank Fusion. If the customer names a brand, gender or category, those are applied as SQL filters first. If the filters return nothing, it retries once without them. Results are cached in Redis for 5 minutes.
- **Color, size and quantity before checkout.** Saying "I want cargo pants" doesn't skip ahead. The bot keeps the item as pending and asks for whatever is missing, checking each answer against the colors, sizes and stock saved on the product. If the customer gives everything in one message, it goes straight to asking for shipping details.
- **Staying on topic.** If the customer wanders off in the middle of picking options or confirming an order, the reply acknowledges it briefly and steers back to where they were. The session in Redis is not touched.
- **Admin dashboard.** React app with light and dark mode. It has product and order tables (with create, edit and delete for products and status changes for orders) and a live inbox of Telegram chats. Live updates use server-sent events.

## How a message moves through the backend

```text
Telegram                REST client               Admin dashboard
   |                        |                           |
TelegramService         ChatController            AdminController
   |                        |                      (JWT, /api/v1/admin)
   | admin took over this chat?
   |-- yes --> save the message, show it in the dashboard, stop
   | no
   +------------+-----------+
                |
         ChatService.processMessage
                |
   1. RedisService.getSessionState        stage, cart, pending item, last reply
   2. IntentService.classifyIntent        20B model -> intent + entities
   3. ChatService.handleSessionAndContext
        - fill color / size / quantity on the pending item
        - search products (LocalDbStoreProvider -> VectorSearchService)
        - merge name / phone / address
        - on confirmation, OrdersService.create
   4. buildStageAwareSystemPrompt         prompt for the current stage
   5. 120B model (with chat history in Redis) writes the reply
   6. Save session to Redis; queue the exchange for Postgres (BullMQ)
                |
         reply goes back to the chat
```

`PROJECT_FLOW.md` has the same trace with more detail on each step.

The session stages are `IDLE`, `SELECTING_VARIANT`, `COLLECTING_USER_INFO` and `CONFIRMING_ORDER`.

## Tech stack

- **Backend:** NestJS 10, TypeScript, Telegraf, JWT auth, class-validator
- **Data:** PostgreSQL with `pgvector`, Prisma 5, Redis (`ioredis`), BullMQ
- **AI:** LangChain (`@langchain/core`, `@langchain/groq`), Groq, `@xenova/transformers`
- **Admin dashboard:** React 19, Vite, TypeScript, FontAwesome, plain CSS
- **Tests:** Jest, ts-jest, `@nestjs/testing`

## Project layout

```text
apps/
  admin/                     React dashboard
    src/
      App.tsx                layout, navigation, login state, theme toggle
      Login.tsx
      Conversations.tsx      live chat inbox, AI/human switch, reply box
      Products.tsx           product table and create/edit form
      Orders.tsx             order table and detail drawer
      api.ts                 REST client and the live-feed helper
      ui.tsx                 modal, confirm dialog, pager, toasts
      index.css
  server/                    NestJS API and Telegram bot
    prisma/
      schema.prisma
      migrations/
      seed.ts                tenant, admin user, 250 products, 5 orders
    src/
      admin/                 dashboard endpoints (/api/v1/admin/*)
      auth/                  login and JWT guard
      chat/                  ChatService, IntentService, LlmService, search,
                             embeddings, prompts, variant checks
        tests/               context-steering.spec.ts, e2e-conversation-flow.spec.ts
      config/                env loading and startup checks
      conversations/         chat records, live feed, background save worker
      database/              Prisma service
      orders/                OrdersService, GET /api/orders/:orderNumber
      products/              ProductsService, store provider, GET /api/products
      redis/                 Redis wrapper, session types, chat history
      telegram/              bot (polling or webhook) and the human-takeover check
    ensure-infra.cjs         runs before dev:server, see below
docker-compose.yml           Postgres (pgvector) and Redis
PROJECT_FLOW.md
```

## Setup

### You need

- Node.js 20 or newer
- Docker (easiest way to get Postgres with `pgvector` and Redis). You can also run your own Postgres, as long as the `vector` extension is available, and your own Redis.
- A Groq API key
- A Telegram bot token from @BotFather

### 1. Install

```bash
npm install
```

### 2. Start Postgres and Redis

```bash
docker compose up -d
```

Postgres is published on host port **5433** (not 5432, to avoid clashing with a local install). Redis is on 6379.

### 3. Environment variables

```bash
cp apps/server/.env.example apps/server/.env
```

Then edit `apps/server/.env`:

| Variable | Notes |
| :--- | :--- |
| `PORT` | API port. Defaults to 3001. |
| `DATABASE_URL` | Required. With the compose file use port 5433: `postgresql://postgres:postgres@localhost:5433/omnichannel_db?schema=public`. The example file says 5432, so change it. |
| `REDIS_URL` | Defaults to `redis://localhost:6379`. |
| `GROQ_API_KEY` | Required. |
| `TELEGRAM_BOT_TOKEN` | Required. |
| `TELEGRAM_USE_POLLING` | Set `true` for local work. No public URL needed. |
| `TELEGRAM_WEBHOOK_URL` | Only needed when polling is off. Must be `https://`. Telegram posts to `/api/v1/telegram/webhook`. |
| `TELEGRAM_WEBHOOK_SECRET` | Optional. Checked against the `X-Telegram-Bot-Api-Secret-Token` header. |
| `TELEGRAM_TENANT_ID` | Required. The store whose catalog the bot uses. Use `demo-store-01`, which is the tenant the seed script creates. |
| `JWT_SECRET` | Required when `NODE_ENV=production`. Use a long random string. |
| `JWT_EXPIRES_IN` | Defaults to `12h`. |

The server checks these at startup and prints every missing one in a single error.

The admin app talks to `http://localhost:3001` by default. To point it somewhere else, set `VITE_API_URL` in `apps/admin/.env`.

### 4. Create the tables and seed data

```bash
npm --workspace=apps/server run prisma:migrate:deploy
npm --workspace=apps/server run prisma:generate
npm run prisma:seed
```

The seed script downloads the embedding model the first time it runs. It creates the `demo-store-01` tenant, 250 products (Nike, Adidas, Puma, Uniqlo, each with colors and sizes), 5 sample orders and one admin user:

- Email: `admin@gmail.com`
- Password: `P@55w0rd`

Change that password before putting this anywhere public.

### 5. Run it

API and Telegram bot, on http://localhost:3001:

```bash
npm run dev:server
```

Before starting Nest, `dev:server` runs `apps/server/ensure-infra.cjs`. It checks that ports 5433 and 6379 accept connections and, if not, runs `docker compose up -d --force-recreate`. This helps when Docker Desktop restarts and the containers are up but the ports aren't published.

Admin dashboard, on http://localhost:5173:

```bash
npm run dev:admin
```

To build both apps: `npm run build`.

## Tests

The Jest suites live in `apps/server/src/chat/tests`, and a root `jest.config.js` wires `ts-jest` to `apps/server/tsconfig.json` so you can run tests from either the repository root or `apps/server`. By default Groq, Redis and the database are faked, so the full run finishes offline in ~2 seconds.

From the repository root (or inside `apps/server`):

```bash
npm test
npx jest src/chat/tests/context-steering.spec.ts
npx jest src/chat/tests/e2e-conversation-flow.spec.ts
```

`context-steering.spec.ts` covers intent handling, slot filling, hybrid search, dynamic Groq `429` failover and cache keys. `e2e-conversation-flow.spec.ts` runs three full conversations through a Nest `TestingModule` (a direct purchase, a chat with tangents in the middle, and a two-item order that ends in a cancel). It checks the prompts and the Redis session on every turn.

Type check:

```bash
npx --prefix apps/server tsc --noEmit -p apps/server/tsconfig.json
# or from inside apps/server:
cd apps/server && npx tsc --noEmit
```

### Against the real Groq models

Set `RUN_LIVE_LLM=1` and `GROQ_API_KEY`. Redis and the product catalog stay faked, while the 20B and 120B calls go to Groq (works from either the root or `apps/server`):

```bash
RUN_LIVE_LLM=1 GROQ_API_KEY="your_key" npx jest src/chat/tests/e2e-conversation-flow.spec.ts
```

Model output varies between runs, so the live mode only checks the main outcomes and prints what the model decided on each turn. It can fail on a run when the model words something differently, and it is slow because it pauses between turns to stay under rate limits.
