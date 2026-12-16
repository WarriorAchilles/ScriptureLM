# Local setup

- **First answer** · 15–30 min with tools installed and GPU acceleration. 30–60 min from scratch. Bible indexing takes ~30–45 min CPU-only.
- **Full library** · Indexing 66 Bible books and ~1,200 sermons takes ~45–75 min on an RX 9070-class GPU or ~14–18 hours CPU-only on a Ryzen 7 7800X3D. Assumes Markdown files ready.

**Included in the clone** · All 66 KJV Bible books as Markdown in `data/sources/bible`.

**Excluded from the clone** · Sermon transcripts and PDFs, source blobs, the database and search index, and Ollama models.

## First question

1. Install Git, Node.js LTS, Docker with Compose, and [Ollama](https://ollama.com/download). Start Docker and Ollama. [Hardware recommendations](README.md#local-hardware-recommendations)
2. Clone this repo. Open a terminal in the repo root.
3. Copy `.env.example` to `.env`. Run the command below and replace `AUTH_SECRET` and `OPERATOR_INGEST_SECRET` in `.env` with its output.

   ```sh
   node -e "for (const k of ['AUTH_SECRET','OPERATOR_INGEST_SECRET']) console.log(k+'='+require('node:crypto').randomBytes(32).toString('hex'))"
   ```

4. Install, start DB, pull models, index the Bible, launch.

   ```sh
   npm ci
   docker compose up --wait
   npm run db:migrate
   ollama pull qwen3:4b-instruct
   ollama pull qwen3-embedding:0.6b
   npx tsx scripts/bulk-ingest-markdown.ts --root ./data/sources/bible --corpus scripture
   npm run dev
   ```

5. Open [localhost:3000](http://localhost:3000). Create account → sign in → **Chat** → **Local** → **Scripture**. Ask “What does John 3:16 say?”

## Full library

1. Put sermon `.md` files in `data/sources/branham-md`. Starting from PDFs? Use the [downloader](scripts/download-vgr-sermon-pdfs.ts) and [converter](scripts/branham-pdfs-to-markdown.ts) with converter `--out ./data/sources/branham-md`.
2. Index sermons.

   ```sh
   npx tsx scripts/bulk-ingest-markdown.ts --root ./data/sources/branham-md --corpus sermon
   ```
