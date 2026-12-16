ALTER TABLE "chunks"
  ADD COLUMN "local_embedding_model" TEXT,
  ADD COLUMN "local_embedding" vector(1024);
