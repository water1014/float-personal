// lib/memory-injector.ts
// Formats locally stored memory entries into compact, attributable prompt context.

import type { MemoryEntry } from "./memory-types";
import { getMemoryDecaySnapshot } from "./memory-emotion-engine";

function safeText(value: unknown): string {
    return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function memoryDate(entry: MemoryEntry): string {
    const raw = entry.metadata?.eventDate;
    const value = typeof raw === "string" ? raw : entry.createdAt;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

function formatMemoryLine(entry: MemoryEntry, now = Date.now()): string {
    const snapshot = getMemoryDecaySnapshot(entry, now);
    const tagsValue = entry.metadata?.tags;
    const tags = Array.isArray(tagsValue)
        ? tagsValue.map(safeText).filter(Boolean).slice(0, 4)
        : [];
    const date = memoryDate(entry);
    const importance = Math.round(Math.max(0, Math.min(1, entry.importance || 0)) * 100);
    const unresolved = entry.metadata?.resolved === false || entry.metadata?.unresolved === true;
    const pinned = entry.metadata?.pinned === true || entry.metadata?.active === true;
    const descriptors = [
        date ? `时间：${date}` : "",
        snapshot.emotion.label ? `情绪：${snapshot.emotion.label}` : "",
        importance >= 80 ? "高重要度" : "",
        unresolved ? "尚待回应" : "",
        pinned ? "重点记忆" : "",
        tags.length ? `标签：${tags.join("、")}` : "",
    ].filter(Boolean);
    return `- ${descriptors.length ? `[${descriptors.join("；")}]` : ""}${descriptors.length ? " " : ""}${safeText(entry.content)}`;
}

/**
 * Format long-term memories with lightweight provenance and recall cues.
 * Ranking and token-budget filtering happen in memory-service before formatting.
 */
export function formatLongTermMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return "";
    const now = Date.now();
    return memories.map(entry => formatMemoryLine(entry, now)).join("\n");
}

export function formatCoreMemories(memories: MemoryEntry[]): string {
    if (memories.length === 0) return "";
    const now = Date.now();
    return memories.map(entry => formatMemoryLine(entry, now)).join("\n");
}
