import { z } from "zod";
import { getEmbeddingConfig } from "@evidencegraph/config";
import { classifyProviderError, IntegrationError } from "./errors.js";
import { withRetry } from "./observability.js";

const inputSchema = z.array(z.string().min(1).max(20_000));

function parseRetryAfterMs(response) {
  const header = response.headers?.get?.("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1_000));
  }
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

export function createEmbeddingClient({
  config = getEmbeddingConfig(),
  fetchImpl = globalThis.fetch,
  metrics,
  retries = 2,
  retryDelayMs = 3_000,
} = {}) {
  if (!config) {
    throw new IntegrationError(
      "EMBEDDING_UNAVAILABLE",
      "No embedding provider is configured.",
    );
  }
  const endpoint = `${config.baseUrl.replace(/\/+$/, "")}/embeddings`;

  function withEmbeddingRetry(operation, signal) {
    return withRetry(operation, {
      retries,
      baseDelayMs: retryDelayMs,
      signal,
      shouldRetry: (error) =>
        error instanceof IntegrationError ? error.retryable : false,
      onRetry: () => metrics?.recordRetry(),
    });
  }

  async function embedBatch(texts, { signal } = {}) {
    const input = inputSchema.max(config.batchSize).parse(texts);
    if (input.length === 0) return [];
    const started = performance.now();
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({ model: config.modelName, input }),
        signal,
      });
      if (!response.ok) {
        const error = new Error("Embedding provider request failed.");
        error.status = response.status;
        const retryAfterMs = parseRetryAfterMs(response);
        if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
        throw classifyProviderError(error, {
          operation: "Embedding provider",
        });
      }
      const payload = await response.json();
      const vectors = payload?.data?.map((item) => item?.embedding);
      if (!Array.isArray(vectors) || vectors.length !== input.length) {
        throw new IntegrationError(
          "EMBEDDING_INVALID_RESULT",
          "The embedding provider returned an unexpected result count.",
        );
      }
      for (const vector of vectors) {
        if (!Array.isArray(vector) || vector.length !== config.dimensions) {
          throw new IntegrationError(
            "EMBEDDING_DIMENSION_MISMATCH",
            `Expected ${config.dimensions} dimensions from the embedding provider.`,
          );
        }
        if (vector.some((value) => !Number.isFinite(value))) {
          throw new IntegrationError(
            "EMBEDDING_INVALID_RESULT",
            "The embedding provider returned a non-finite vector value.",
          );
        }
      }
      const tokens = Number(payload?.usage?.total_tokens ?? 0);
      metrics?.recordCall({
        operation: "embedding",
        durationMs: performance.now() - started,
        tokens: Number.isFinite(tokens) ? tokens : 0,
        ok: true,
      });
      return vectors;
    } catch (error) {
      if (error instanceof IntegrationError) {
        metrics?.recordCall({
          operation: "embedding",
          durationMs: performance.now() - started,
          ok: false,
          code: error.code,
        });
        throw error;
      }
      const classified = classifyProviderError(error, {
        operation: "Embedding provider",
      });
      metrics?.recordCall({
        operation: "embedding",
        durationMs: performance.now() - started,
        ok: false,
        code: classified.code,
      });
      throw classified;
    }
  }

  async function embedDocuments(texts, { signal } = {}) {
    inputSchema.parse(texts);
    const vectors = [];
    for (let index = 0; index < texts.length; index += config.batchSize) {
      const batch = texts.slice(index, index + config.batchSize);
      const batchVectors = await withEmbeddingRetry(
        () => embedBatch(batch, { signal }),
        signal,
      );
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  async function embedQuery(text, { signal } = {}) {
    const [vector] = await withEmbeddingRetry(
      () => embedBatch([text], { signal }),
      signal,
    );
    return vector;
  }

  return {
    dimensions: config.dimensions,
    embedBatch,
    embedDocuments,
    embedQuery,
    modelName: config.modelName,
  };
}
