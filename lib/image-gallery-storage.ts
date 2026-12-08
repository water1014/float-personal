import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export type ImageGallerySource = "generated" | "user-sent" | "character-sent";

export type ImageGalleryItem = {
  id: string;
  mediaRef: string;
  messageId?: string;
  source: ImageGallerySource;
  createdAt: number;
  characterId?: string;
  characterName?: string;
  sessionId?: string;
  prompt?: string;
  fileName?: string;
  note?: string;
  caption?: string;
};

const STORAGE_KEY = "float_image_gallery_v1";
registerKvMigration(STORAGE_KEY);

function readItems(): ImageGalleryItem[] {
  try {
    const raw = kvGet(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ImageGalleryItem =>
      Boolean(item && typeof item === "object" &&
        typeof (item as ImageGalleryItem).id === "string" &&
        typeof (item as ImageGalleryItem).mediaRef === "string" &&
        ["generated", "user-sent", "character-sent"].includes((item as ImageGalleryItem).source)
      )
    );
  } catch {
    return [];
  }
}

function writeItems(items: ImageGalleryItem[]): void {
  kvSet(STORAGE_KEY, JSON.stringify(items));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("float-image-gallery-updated"));
  }
}

export function listImageGalleryItems(source?: ImageGallerySource): ImageGalleryItem[] {
  const items = readItems();
  return (source ? items.filter(item => item.source === source) : items)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function addImageGalleryItem(input: Omit<ImageGalleryItem, "id" | "createdAt"> & { createdAt?: number }): ImageGalleryItem {
  const items = readItems();
  // Avoid duplicate entries when the same message is re-processed.
  const existing = items.find(item => (input.messageId && item.messageId === input.messageId) || (item.mediaRef === input.mediaRef && item.source === input.source));
  if (existing) {
    const merged = { ...existing, ...input, id: existing.id, createdAt: existing.createdAt };
    writeItems(items.map(item => item.id === existing.id ? merged : item));
    return merged;
  }
  const item: ImageGalleryItem = {
    ...input,
    id: `gallery_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: input.createdAt ?? Date.now(),
  };
  writeItems([item, ...items]);
  return item;
}

export function updateImageGalleryItem(id: string, patch: Partial<Pick<ImageGalleryItem, "prompt" | "fileName" | "note" | "caption">>): void {
  writeItems(readItems().map(item => item.id === id ? { ...item, ...patch } : item));
}

export function removeImageGalleryItem(id: string): void {
  writeItems(readItems().filter(item => item.id !== id));
}
