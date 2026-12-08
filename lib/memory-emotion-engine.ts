// Local emotional-memory scoring inspired by Ombre Brain.
// All scoring runs on-device. No memory server, database service, or network call.
import type { MemoryEntry } from "./memory-types";

export type MemoryEmotion = {
  valence: number; // -1 (negative) .. +1 (positive)
  arousal: number; // 0 (calm) .. 1 (high intensity)
  intensity: number;
  label: string;
};

const POSITIVE = ["开心", "幸福", "喜欢", "爱", "安心", "温柔", "期待", "满足", "感谢", "珍惜", "快乐", "高兴", "心动", "舒服", "放心", "陪伴", "拥抱", "成功"];
const NEGATIVE = ["难过", "伤心", "生气", "愤怒", "害怕", "担心", "焦虑", "失望", "孤独", "委屈", "痛苦", "讨厌", "分开", "离开", "争吵", "哭", "崩溃", "后悔"];
const HIGH_AROUSAL = ["突然", "第一次", "终于", "永远", "绝不", "重要", "承诺", "告白", "求婚", "分手", "离婚", "危机", "惊喜", "崩溃", "哭", "争吵", "生日", "纪念日"];

function countHits(text: string, words: string[]): number {
  return words.reduce((count, word) => count + (text.includes(word) ? 1 : 0), 0);
}

export function hasOpenLoopSignal(content: string): boolean {
  return /(还没解决|尚未解决|等待回复|等你回复|答应过|约定|下次再|以后再|未完成|还没决定|待处理|还欠|还没有说完)/.test(content);
}

export function analyzeMemoryEmotion(content: string): MemoryEmotion {
  const text = content.toLowerCase();
  const positive = countHits(text, POSITIVE);
  const negative = countHits(text, NEGATIVE);
  const hits = positive + negative;
  const valence = hits === 0 ? 0 : Math.max(-1, Math.min(1, (positive - negative) / Math.max(2, hits)));
  const arousal = Math.max(0, Math.min(1, 0.12 + countHits(text, HIGH_AROUSAL) * 0.16 + Math.min(hits, 4) * 0.08));
  const intensity = Math.max(0, Math.min(1, Math.abs(valence) * 0.65 + arousal * 0.35));
  const label = valence > 0.25 ? "温暖" : valence < -0.25 ? "低落" : arousal > 0.62 ? "强烈" : "平静";
  return { valence, arousal, intensity, label };
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export type MemoryDecaySnapshot = {
  retention: number;
  score: number;
  halfLifeDays: number;
  ageDays: number;
  emotion: MemoryEmotion;
};

export function getMemoryDecaySnapshot(entry: MemoryEntry, now = Date.now()): MemoryDecaySnapshot {
  const meta = entry.metadata ?? {};
  const stored = meta.emotion && typeof meta.emotion === "object" ? meta.emotion as Record<string, unknown> : {};
  // Older memories may predate emotion metadata. Infer their signal locally
  // from the saved text so existing archives benefit without a migration.
  const inferredEmotion = analyzeMemoryEmotion(entry.content);
  const emotion = {
    valence: finite(stored.valence, inferredEmotion.valence),
    arousal: Math.max(0, Math.min(1, finite(stored.arousal, inferredEmotion.arousal))),
    intensity: Math.max(0, Math.min(1, finite(stored.intensity, inferredEmotion.intensity))),
    label: typeof stored.label === "string" ? stored.label : inferredEmotion.label,
  };
  const ageDays = Math.max(0, (now - new Date(entry.createdAt).getTime()) / 86400000);
  const importance = Math.max(0, Math.min(1, finite(entry.importance, 0.5)));
  // Important and emotionally intense memories fade more slowly; fading affects recall priority only.
  const halfLifeDays = 28 + importance * 120 + emotion.arousal * 100 + emotion.intensity * 70;
  const retention = Math.pow(0.5, ageDays / halfLifeDays);
  const unresolved = meta.resolved === false || meta.unresolved === true;
  const score = Math.max(0, Math.min(1, importance * 0.38 + emotion.intensity * 0.18 + retention * 0.28 + (unresolved ? 0.16 : 0)));
  return { retention, score, halfLifeDays, ageDays, emotion };
}

export function rankMemoriesByLocalSignal(entries: MemoryEntry[], relevance: Map<string, number>, now = Date.now()): MemoryEntry[] {
  return [...entries].sort((a, b) => {
    const scoreA = getMemoryDecaySnapshot(a, now).score + (relevance.get(a.id) ?? 0) * 0.3;
    const scoreB = getMemoryDecaySnapshot(b, now).score + (relevance.get(b.id) ?? 0) * 0.3;
    return scoreB - scoreA || b.createdAt.localeCompare(a.createdAt);
  });
}
