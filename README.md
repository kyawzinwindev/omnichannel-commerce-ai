# Omnichannel Commerce AI

Omnichannel Commerce AI is a conversational shopping assistant and operator dashboard built for apparel retail. Customers browse products, select garment variants, and place orders over Telegram or HTTP chat, while store operators manage inventory, fulfill orders, and take over live conversations from a web dashboard. Under the hood, it pairs state-aware LLM intent reasoning and conversational steering with hybrid `pgvector` + PostgreSQL full-text product retrieval and Redis-backed session state.

## Key Features

- **Pure LLM State-Aware Dialogue Engine**: Every incoming message is evaluated against the active Redis session stage (`IDLE`, `SELECTING_VARIANT`, `COLLECTING_USER_INFO`, `CONFIRMING_ORDER`), pending cart/variant state, and the assistant's previous message. Groq `openai/gpt-oss-20b` handles structured JSON intent classification and entity extraction with zero hardcoded keyword or regex fast-paths, while `openai/gpt-oss-120b` generates plain-text replies and re-anchors users back to the active task when they drift off-topic.
- **RAG Hybrid Search with Metadata Pre-Filtering**: Product lookups combine 384-dimensional local dense embeddings (`Xenova/all-MiniLM-L6-v2` via `@xenova/transformers` and PostgreSQL `pgvector`) with lexical full-text search (`to_tsvector` / `ts_rank_cd` plus `ILIKE` term boosting), merged via Reciprocal Rank Fusion (`k = 60`). Structured filters (`brand`, `targetGender`, `categoryType`) narrow candidates in SQL before ranking, automatically retry without strict filters on zero-result mismatches, and cache results in Redis for 5 minutes.
- **Apparel Variant Slot-Filling & Checkout**: Purchasing an item requires valid `color`, `size`, and `quantity` values checked against the product's actual options and stock in PostgreSQL. Partial requests (e.g., `"I want cargo pants"`) hold the session in `SELECTING_VARIANT` and prompt only for missing slots, while complete requests (e.g., `"2 black cargo pants in size M"`) validate all slots in one turn and advance directly to shipping details (`name`, `phone`, `address`) and final order confirmation.
- **Admin Dashboard & Live Human Takeover**: A minimalist React dashboard (with persistent light/dark mode and FontAwesome iconography) provides paginated Product and Order CRUD—including comma-separated `colors` and `sizes` management—alongside a live Server-Sent Events (SSE) conversation view. Operators can switch any Telegram chat between `AI Mode` and `Human Mode`; enabling Human Mode bypasses the LLM pipeline and lets staff reply directly to the customer on Telegram.

## Architecture & Request Flow

```text
Telegram (Webhook / Polling)          REST Client               Admin Dashboard (React)
            |                              |                               |
            v                              v                               | SSE + JWT REST
   TelegramController /             ChatController                         v
    TelegramService               (POST /api/v1/chat)               AdminController
            |                              |                       (/api/v1/admin/*)
            v                              |                               |
  ConversationsService                     |                               |
  [isHumanMode === true?] -- yes --> Save USER msg & notify SSE (LLM bypassed)
            | no                           |
            +--------------+---------------+
                           |
                           v
              ChatService.processMessage
                           |
      +--------------------+--------------------+
      | 1. Load session                         | 2. Classify intent & entities
      v                                         v
 RedisService.getSessionState          IntentService.classifyIntent
 (stage, cart, pendingItem,            (Groq openai/gpt-oss-20b, JSON mode)
  draftOrder, lastBotMessage)                   |
      |                                         |
      +--------------------+--------------------+
                           |
                           v
          ChatService.handleSessionAndContext
          - Variant slot-filling (SELECTING_VARIANT) & option validation
          - Hybrid catalog lookup: LocalDbStoreProvider -> VectorSearchService
            (pgvector cosine + PostgreSQL tsvector + RRF, Redis 5m cache)
          - Checkout details merge (COLLECTING_USER_INFO)
          - Order creation: OrdersService.create (CONFIRMING_ORDER -> IDLE)
                           |
                           v
          buildStageAwareSystemPrompt + RunnableWithMessageHistory
          (Groq openai/gpt-oss-120b + RedisChatMessageHistory)
                           |
      +--------------------+--------------------+
      |                                         |
      v                                         v
 Channel Reply                         BullMQ 'chat-persistence' Queue
 (Telegram ctx.reply / HTTP JSON)      -> ChatPersistenceProcessor -> PostgreSQL
```

For a method-by-method trace of each layer, see `PROJECT_FLOW.md`.

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Backend** | Node.js, NestJS 10, TypeScript 5, Telegraf (Telegram Bot API), Passport / `@nestjs/jwt`, `class-validator` |
| **Database, Cache & Queue** | PostgreSQL + `pgvector` (`ankane/pgvector:v0.5.1`), Prisma 5, Redis (`ioredis`), BullMQ (`@nestjs/bullmq`), RxJS (SSE stream) |
| **AI & Retrieval** | LangChain (`@langchain/core`, `@langchain/groq`), Groq (`openai/gpt-oss-20b` & `openai/gpt-oss-120b`), `@xenova/transformers` (`Xenova/all-MiniLM-L6-v2`, 384-d vectors) |
| **Frontend (Admin)** | React 19, Vite 8, TypeScript 6, FontAwesome (`@fortawesome/react-fontawesome`), custom CSS variables (Light/Dark Zinc theme) |
| **Testing & Tooling** | Jest 30, `ts-jest`, `@nestjs/testing`, `oxlint` |

## Project Structure

```text
omnichannel-commerce-ai/
├── apps/
│   ├── admin/                         # React + Vite operator dashboard
│   │   ├── src/
│   │   │   ├── App.tsx                # Layout, navigation, auth state, light/dark theme toggle
│   │   │   ├── Login.tsx              # Admin JWT sign-in view
│   │   │   ├── Conversations.tsx      # Live SSE Telegram inbox, AI/Human mode switch, agent composer
│   │   │   ├── Products.tsx           # Catalog table, filters, create/edit modal (colors & sizes)
│   │   │   ├── Orders.tsx             # Orders table, date/status filters, detail drawer
│   │   │   ├── api.ts                 # Typed REST client & EventSource SSE helper
│   │   │   ├── ui.tsx                 # Shared Modal, ConfirmDialog, Pager, ToastProvider
│   │   │   └── index.css              # Light & dark design tokens and component styles
│   │   └── vite.config.ts
│   └── server/                        # NestJS API, Telegram bot & AI pipeline
│       ├── prisma/
│       │   ├── migrations/            # SQL migrations (pgvector, apparel schema, product variants)
│       │   ├── schema.prisma          # User, Tenant, Conversation, Message, Product, Order, OrderItem
│       │   └── seed.ts                # Seeds tenant, admin user, 250 embedded products & 5 orders
│       ├── src/
│       │   ├── admin/                 # JWT-protected CRUD, SSE stream, human takeover endpoints
│       │   ├── auth/                  # POST /api/v1/auth/login & JwtAuthGuard
│       │   ├── chat/                  # ChatService, IntentService, LlmService, VectorSearchService,
│       │   │   │                      # EmbeddingsService, variant-slots, stage-aware prompts
│       │   │   └── tests/             # context-steering.spec.ts & e2e-conversation-flow.spec.ts
│       │   ├── config/                # Env loader & boot-time validation
│       │   ├── conversations/         # Conversation state, SSE event bus, BullMQ persistence worker
│       │   ├── database/              # PrismaService lifecycle & connection retry
│       │   ├── orders/                # OrdersService & GET /api/orders/:orderNumber
│       │   ├── products/              # ProductsService, LocalDbStoreProvider & GET /api/products
│       │   ├── redis/                 # RedisService, UserSessionState types, RedisChatMessageHistory
│       │   └── telegram/              # Telegraf polling/webhook adapter & human-mode gate
│       ├── .env.example               # Backend environment variable template
│       └── ensure-infra.cjs           # Pre-start check that brings up Docker Postgres/Redis if down
├── docker-compose.yml                 # Local PostgreSQL (pgvector, port 5433) & Redis (port 6379)
├── PROJECT_FLOW.md                    # Detailed class-and-method execution pipeline
└── package.json                       # npm workspaces root scripts
```

## Getting Started (Local Setup)

### Prerequisites

- **Node.js** 20+ and **npm** 10+
- **Docker & Docker Compose** (recommended for running PostgreSQL with `pgvector` and Redis), or local instances of PostgreSQL (with the `vector` extension enabled) and Redis

### 1. Install Dependencies

From the repository root:

```bash
npm install
```

### 2. Start PostgreSQL (`pgvector`) and Redis

```bash
docker compose up -d
```

Note on ports: `docker-compose.yml` maps PostgreSQL to host port **`5433`** (`localhost:5433 -> 5432`) so it does not clash with a local Postgres installation, and Redis to **`6379`**.

### 3. Configure Environment Variables

Copy the example file into `apps/server/.env` and fill in your API keys:

```bash
cp apps/server/.env.example apps/server/.env
```

Update `apps/server/.env`:

```env
PORT=3001
# Use port 5433 when running via docker-compose.yml (or 5432 for a local Postgres install)
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/omnichannel_db?schema=public"
REDIS_URL="redis://localhost:6379"

# Required: Groq API key (powers openai/gpt-oss-20b and openai/gpt-oss-120b)
GROQ_API_KEY="your_groq_api_key_here"

# Required: Telegram Bot token from @BotFather
TELEGRAM_BOT_TOKEN="your_telegram_bot_token_here"

# Set true for local development (uses long polling; no public HTTPS tunnel required)
TELEGRAM_USE_POLLING=true
# Required only when TELEGRAM_USE_POLLING=false (must be https://, routes to POST /api/v1/telegram/webhook)
TELEGRAM_WEBHOOK_URL=""
TELEGRAM_WEBHOOK_SECRET=""

TELEGRAM_TENANT_ID="demo-store-01"

JWT_SECRET="change-me-to-a-long-random-string"
JWT_EXPIRES_IN="12h"
```

`validateEnv` checks `DATABASE_URL`, `GROQ_API_KEY`, `TELEGRAM_BOT_TOKEN`, and the polling/webhook settings on startup and fails fast if any required variable is missing.

Optional frontend configuration: `apps/admin` defaults to `http://localhost:3001`. To point it at another backend URL, set `VITE_API_URL` in `apps/admin/.env`.

### 4. Run Database Migrations and Seed Data

Apply the Prisma migrations and generate the Prisma client:

```bash
npm --workspace=apps/server run prisma:migrate:deploy
npm --workspace=apps/server run prisma:generate
```

Seed the database (downloads `Xenova/all-MiniLM-L6-v2` on first run to generate 384-d embeddings for 250 apparel products across Nike, Adidas, Puma, and Uniqlo, plus 5 sample orders and the default tenant `demo-store-01`):

```bash
npm run prisma:seed
```

Default admin credentials created by the seed script:

- **Email**: `admin@gmail.com`
- **Password**: `P@55w0rd`

### 5. Start the Backend and Admin Dashboard

In terminal 1 — start the NestJS API and Telegram bot (`http://localhost:3001`):

```bash
npm run dev:server
```

`dev:server` runs `ensure-infra.cjs` beforehand to verify TCP connectivity to ports `5433` and `6379`, automatically recreating the Docker containers if port forwarding was dropped after a Docker restart.

In terminal 2 — start the Vite admin dashboard (`http://localhost:5173`):

```bash
npm run dev:admin
```

Production builds for both workspaces can be verified from the root with:

```bash
npm run build
```

## Running Tests

All unit and integration tests live in `apps/server` and mock Groq, Redis, and database calls by default so they run offline in ~2 seconds.

Run the full server test suite:

```bash
npm --workspace=apps/server test
```

Run individual test suites or type-checking from `apps/server`:

```bash
cd apps/server

# Unit & steering suite (pure-LLM intent pipeline, variant slot-filling, RRF hybrid search, cache keys)
npx jest src/chat/tests/context-steering.spec.ts

# Multi-turn NestJS TestingModule E2E suite (direct purchase, mid-flow drift/recall, multi-item + cancel)
npx jest src/chat/tests/e2e-conversation-flow.spec.ts

# TypeScript compiler check
npx tsc --noEmit
```

### Live Groq Mode (Optional)

Both test files support running against the live Groq endpoints (`openai/gpt-oss-20b` and `openai/gpt-oss-120b`) when `RUN_LIVE_LLM=1` and `GROQ_API_KEY` are set:

```bash
cd apps/server
RUN_LIVE_LLM=1 GROQ_API_KEY="your_groq_api_key" npx jest src/chat/tests/e2e-conversation-flow.spec.ts
```
