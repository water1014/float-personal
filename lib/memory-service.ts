// High-level local memory orchestration. Persistent memory stays in this APK's IndexedDB.
import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntriesByType } from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { generateEmbedding, resolveEmbeddingModel, cosineSimilarity, keywordSearch } from "./memory-embedding";
import { estimateTokens } from "./token-counter";
import { rankMemoriesByLocalSignal } from "./memory-emotion-engine";

export async function retrieveMemoriesForPrompt(characterId: string, currentContext: string, config: MemoryConfig): Promise<MemoryEntry[]> {
  const entries = await loadMemoryEntriesByType(characterId, "long_term");
  if (entries.length === 0 || !currentContext.trim()) return [];
  const relevance = new Map<string, number>();
  const keywordResults = keywordSearch(currentContext, entries, Math.min(entries.length, 80));
  for (const result of keywordResults) relevance.set(result.entry.id, result.score);

  // Optional semantic recall uses an already-configured embedding provider.
  // If unavailable or offline, local keyword + emotion + decay ranking still works.
  const embeddingConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
  if (embeddingConfig && resolveEmbeddingModel(embeddingConfig)) {
    try {
      const queryEmbedding = await generateEmbedding(currentContext, embeddingConfig);
      if (queryEmbedding) {
        for (const entry of entries) {
          if (!entry.embedding?.length) continue;
          relevance.set(entry.id, Math.max(relevance.get(entry.id) ?? 0, cosineSimilarity(queryEmbedding, entry.embedding)));
        }
      }
    } catch {
      // Memory retrieval must remain usable without network access.
    }
  }
  return fillByBudget(rankMemoriesByLocalSignal(entries, relevance), config.longTermTokenBudget);
}

export async function retrieveCoreMemoriesForPrompt(characterId: string, config: MemoryConfig): Promise<MemoryEntry[]> {
  const entries = await loadMemoryEntriesByType(characterId, "core");
  const ranked = [...entries].sort((a, b) => {
    const aActive = a.metadata?.active ? 1 : 0;
    const bActive = b.metadata?.active ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    if (a.importance !== b.importance) return b.importance - a.importance;
    const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
    const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
    return bDate.localeCompare(aDate);
  });
  return fillByBudget(ranked, config.coreMemoryTokenBudget);
}

function fillByBudget(entries: MemoryEntry[], budget: number): MemoryEntry[] {
  const result: MemoryEntry[] = [];
  let used = 0;
  for (const entry of entries) {
    const tokens = estimateTokens(entry.content) + 4;
    if (used + tokens > budget) continue;
    result.push(entry);
    used += tokens;
  }
  return result;
}
