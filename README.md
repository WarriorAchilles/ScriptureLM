# ScriptureLM

**[Local setup guide](SETUP.md)**

NotebookLM-style theological research workspace (shared catalog, RAG chat, grounded summaries). Product scope and architecture live in [`planning-docs/NOTEBOOKLM-CLONE-MASTER-SPEC.md`](planning-docs/NOTEBOOKLM-CLONE-MASTER-SPEC.md).

## Web app

The UI and API are a **Next.js** (App Router) app in this repo (see Step 01 in [`planning-docs/steps/01-nextjs-monolith-scaffold.md`](planning-docs/steps/01-nextjs-monolith-scaffold.md)).

**Prerequisites:** Node.js LTS and npm.

| Command | Purpose |
| --- | --- |
| `npm install` | Install dependencies |
| `npm run dev` | Development server ([http://localhost:3000](http://localhost:3000)) |
| `npm run build` | Production build |
| `npm run start` | Run the production server (after `build`) |
| `npm run lint` | ESLint |
| `npm run check-env` | When `NODE_ENV=production` or `REQUIRE_FULL_ENV=1`, verify required env vars are set (values are not printed); otherwise no-op |
| `docker compose up -d` | Start local Postgres + pgvector (Step 02; requires Docker) |
| `npm run db:migrate:dev` | Apply Prisma migrations to `DATABASE_URL` (first-time / schema changes) |
| `npm run db:migrate` | Apply migrations (e.g. CI/production-style) |
| `npm run db:check` | Verify `DATABASE_URL` accepts connections (`SELECT 1`) |
| `npm run db:check:rds` | Same using `DATABASE_URL_RDS_DEV` if set; exits 0 with “skipping” if unset (CI-friendly) |

**Health check:** with the app running, `GET /api/health` should return `200` and JSON `{ "ok": true }` (no database required).

**pgvector:** after migrations, `SELECT extname FROM pg_extension WHERE extname = 'vector'` should return a row on the compose database.

## Local hardware recommendations

These are starting estimates for one user running ScriptureLM, Ollama, and PostgreSQL on the same machine at ScriptureLM's default 16,384-token generation context.

| Setup | Recommended hardware |
| --- | --- |
| Minimum for the default `qwen3:4b-instruct` model | 4 CPU cores, 16 GB system RAM or unified memory, and 20 GB free SSD space. CPU-only inference works, but replies and long summaries will take longer. |
| GPU acceleration for the default model | Keep 16 GB system RAM and aim for an Ollama-compatible GPU with 8 GB VRAM. On Apple silicon, start with 16 GB unified memory. |
| Optional `qwen3.5:9b` or `gemma4:12b` | Aim for 32 GB system RAM and 16 GB VRAM for GPU acceleration, or 24 GB unified memory on Apple silicon. |

The default chat and embedding downloads total about 3.2 GB. Each optional model adds about 7–8 GB. Leave extra disk space for source files, the PostgreSQL database, and search indexes as your library grows. [Default chat model](https://ollama.com/library/qwen3:4b-instruct) · [Embedding model](https://ollama.com/library/qwen3-embedding:0.6b) · [Qwen 3.5 9B](https://ollama.com/library/qwen3.5:9b) · [Gemma 4 12B](https://ollama.com/library/gemma4:12b)

Longer contexts increase runtime memory usage. While a model is loaded, run `ollama ps` to see how much of it Ollama placed on the GPU. [Ollama context and memory](https://docs.ollama.com/context-length) · [Supported GPUs](https://docs.ollama.com/gpu)

## Local and Cloud modes

**Local** is the default. Ollama embeds source passages and search queries, streams chat replies, and generates both kinds of summary. Start [Ollama](https://ollama.com/download), download the models once, and apply the database migration.

```powershell
ollama pull qwen3:4b-instruct
ollama pull qwen3-embedding:0.6b
npm run db:migrate
npm run embeddings:backfill -- local
```

The backfill adds missing embeddings from existing PostgreSQL passages. It keeps the same source and passage IDs, preserves existing Bedrock embeddings, and can be resumed by running the same command again. If an index is incomplete, chat asks you to finish the backfill for that mode before searching the affected sources.

ScriptureLM connects to `http://127.0.0.1:11434` from the Next.js server. Set `OLLAMA_BASE_URL` to use a different Ollama server and `OLLAMA_MODEL` to use another generation model. `OLLAMA_CONTEXT_TOKENS` defaults to 16,384 for generation. The local index uses `qwen3-embedding:0.6b`. For offline operation, use a local `DATABASE_URL`, filesystem source storage, and password sign-in.

If Ollama repeats one character throughout a reply on Windows with an AMD GPU, set `OLLAMA_LLM_LIBRARY=vulkan` in Ollama's environment and restart Ollama. This configuration resolved the repeated-output issue on an RX 9070.

In Local mode, use the **Local model** selector on Chat or Summaries. Your browser remembers the selection across both pages. Qwen 3.5 9B and Gemma 4 12B are listed alongside the server default. Download the models you want to use with `ollama pull qwen3.5:9b` or `ollama pull gemma4:12b`.

To add another model, pull its Ollama tag and add it to the comma-separated `OLLAMA_CHAT_MODELS` setting in `.env`, then restart ScriptureLM. For example, `OLLAMA_CHAT_MODELS="qwen3.5:9b,gemma4:12b,qwen3:14b"`. Model selection applies to generation and uses the existing local search index.

**Cloud** uses Claude for generation and Bedrock for embeddings. Set the following in `.env`, configure AWS credentials or an IAM role with Bedrock access, and restart ScriptureLM.

```dotenv
ANTHROPIC_API_ENABLED="1"
ANTHROPIC_API_KEY="your-key"
AWS_REGION="us-east-2"
BEDROCK_EMBEDDING_MODEL_ID="amazon.titan-embed-text-v2:0"
```

The **Workspace mode** selector on Workspace, Chat, and Summaries remembers your choice in that browser. A hosted deployment can set `SCRIPTURELM_MODE=cloud` to open in Cloud mode by default. The server's default mode also determines which index ingestion writes. Run `npm run embeddings:backfill -- local` or `npm run embeddings:backfill -- cloud` to add new passages to the other index. The Cloud backfill makes billable Bedrock calls for missing passages. Cloud chat sends the retrieval query to Bedrock and sends the generation prompt, retrieved excerpts, and any enabled conversation history to Anthropic.

Both modes use the same configured database and library. For a separate hosted deployment, copy the library database and use source storage accessible from that deployment if it will ingest or reprocess original files.

## Local development — database

This project assumes **two layers** for Postgres during development:

1. **Primary — Docker Postgres + pgvector**  
   Run via `docker compose` (see Step 02 in [`planning-docs/steps/02-local-postgres-pgvector.md`](planning-docs/steps/02-local-postgres-pgvector.md)). Point **`DATABASE_URL`** in `.env` at this instance for everyday coding, tests, and offline work.  
   Compose maps **host port `5433` → container `5432`** so a PostgreSQL install already bound to `5432` on your machine does not block the stack; change `ports` in `docker-compose.yml` to `5432:5432` if you prefer the default host port and nothing else uses it.

2. **Optional — cloud dev RDS**  
   When you need behavior closer to production (network, RDS parameters, shared dev data), provision a **dev RDS** Postgres instance with pgvector and use a second URL (e.g. **`DATABASE_URL_RDS_DEV`** in `.env`). The running app still reads **`DATABASE_URL`** only: copy the RDS URL into **`DATABASE_URL`** when you want the app and migrations to hit RDS, or use your own comment/uncomment convention — do **not** run destructive migrations against the wrong target.

Implementation steps for agents and operators: [`planning-docs/steps/README.md`](planning-docs/steps/README.md).
