import "dotenv/config";
import { getServerEnv, hasCloudModeConfig } from "@/lib/config";
import { backfillEmbeddings } from "@/lib/embeddings/embed-chunks-for-source";
import prisma from "@/lib/prisma";

async function main() {
  const mode = process.argv[2];
  if (mode !== "local" && mode !== "cloud") {
    throw new Error("Choose an index with npm run embeddings:backfill -- local|cloud.");
  }
  if (mode === "cloud" && !hasCloudModeConfig(getServerEnv())) {
    throw new Error("Cloud mode must be enabled before building the Bedrock index.");
  }
  let nextReport = 512;
  console.info(`Building the ${mode} index from ready passages in PostgreSQL.`);
  const written = await backfillEmbeddings(mode, {
    onProgress(count) {
      if (count < nextReport) return;
      console.info(`Embedded ${count} passages.`);
      nextReport = count + 512;
    },
  });
  console.info(`Backfill complete. Wrote ${written} ${mode} embeddings.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof Error && error.cause instanceof Error) {
    console.error(error.cause.message);
  }
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
