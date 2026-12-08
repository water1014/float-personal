"use client";

import { useEffect, useMemo, useState } from "react";
import { Copy, Image as ImageIcon, Trash2, X } from "lucide-react";
import { loadMediaBlob, isMediaStoreRef } from "@/lib/media-cache-storage";
import { generateImageFromConfiguredApi } from "@/lib/image-generation-service";
import { rewriteImagePromptWithAI } from "@/lib/image-prompt-assistant";
import {
  listImageGalleryItems,
  removeImageGalleryItem,
  updateImageGalleryItem,
  type ImageGalleryItem,
  type ImageGallerySource,
} from "@/lib/image-gallery-storage";

type GalleryFilter = "all" | ImageGallerySource;

const FILTERS: Array<{ id: GalleryFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "generated", label: "AI 生成" },
  { id: "user-sent", label: "我发出的" },
  { id: "character-sent", label: "角色发来的" },
];

export function ImageGalleryPage() {
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [items, setItems] = useState<ImageGalleryItem[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<ImageGalleryItem | null>(null);
  const [promptDraft, setPromptDraft] = useState("");
  const [regenerating, setRegenerating] = useState(false);
  const [generationError, setGenerationError] = useState("");
  const [rewriteInstruction, setRewriteInstruction] = useState("");
  const [rewriteBusy, setRewriteBusy] = useState(false);
  const [rewriteError, setRewriteError] = useState("");
  const [aiPromptSuggestion, setAiPromptSuggestion] = useState("");

  const refresh = () => setItems(listImageGalleryItems());
  useEffect(() => {
    refresh();
    const onUpdated = () => refresh();
    window.addEventListener("float-image-gallery-updated", onUpdated);
    return () => window.removeEventListener("float-image-gallery-updated", onUpdated);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const created: string[] = [];
    void (async () => {
      const next: Record<string, string> = {};
      for (const item of items) {
        if (!isMediaStoreRef(item.mediaRef)) {
          next[item.id] = item.mediaRef;
          continue;
        }
        const media = await loadMediaBlob(item.mediaRef);
        if (!media) continue;
        const url = URL.createObjectURL(media.blob);
        created.push(url);
        next[item.id] = url;
      }
      if (!cancelled) setUrls(next);
      else created.forEach(url => URL.revokeObjectURL(url));
    })();
    return () => {
      cancelled = true;
      created.forEach(url => URL.revokeObjectURL(url));
    };
  }, [items]);

  const visibleItems = useMemo(
    () => filter === "all" ? items : items.filter(item => item.source === filter),
    [filter, items],
  );

  const openItem = (item: ImageGalleryItem) => {
    setSelected(item);
    setPromptDraft(item.prompt || "");
    setAiPromptSuggestion("");
    setRewriteInstruction("");
    setRewriteError("");
  };

  const savePrompt = () => {
    if (!selected) return;
    updateImageGalleryItem(selected.id, { prompt: promptDraft });
    const updated = { ...selected, prompt: promptDraft };
    setSelected(updated);
    refresh();
  };

  const askAIToRewritePrompt = async () => {
    if (!selected || !promptDraft.trim() || rewriteBusy) return;
    setRewriteBusy(true);
    setRewriteError("");
    setAiPromptSuggestion("");
    try {
      const suggestion = await rewriteImagePromptWithAI(promptDraft.trim(), {
        characterId: selected.characterId,
        instruction: rewriteInstruction.trim(),
      });
      setAiPromptSuggestion(suggestion);
    } catch (error) {
      setRewriteError(error instanceof Error ? error.message : String(error));
    } finally {
      setRewriteBusy(false);
    }
  };

  const regenerateFromPrompt = async () => {
    if (!selected || !promptDraft.trim() || regenerating) return;
    setRegenerating(true);
    setGenerationError("");
    try {
      const result = await generateImageFromConfiguredApi({
        description: promptDraft.trim(),
        characterId: selected.characterId,
        // AI-generated gallery prompts already contain the original preset and character details.
        promptIsFinal: selected.source === "generated",
      });
      if (!result) throw new Error("请先在设置中启用并配置生图服务。");
      const latest = listImageGalleryItems("generated")[0];
      refresh();
      if (latest) openItem(latest);
    } catch (error) {
      setGenerationError(error instanceof Error ? error.message : String(error));
    } finally {
      setRegenerating(false);
    }
  };

  const copyPrompt = async () => {
    if (!promptDraft.trim()) return;
    try {
      await navigator.clipboard.writeText(promptDraft);
    } catch {
      const input = document.createElement("textarea");
      input.value = promptDraft;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
    }
  };

  const removeSelected = () => {
    if (!selected) return;
    removeImageGalleryItem(selected.id);
    setSelected(null);
    refresh();
  };

  const sourceLabel = (source: ImageGallerySource) =>
    source === "generated" ? "AI 生成" : source === "user-sent" ? "我发出的" : "角色发来的";

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="px-4 pb-8">
        {selected ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <span className="ts-12 opacity-65">{sourceLabel(selected.source)} · {new Date(selected.createdAt).toLocaleString()}</span>
              <button type="button" className="ui-bare-btn" onClick={() => setSelected(null)} aria-label="关闭详情"><X size={18} /></button>
            </div>
            {urls[selected.id] ? (
              <img src={urls[selected.id]} alt={selected.fileName || "相册图片"} className="max-h-[48vh] w-full rounded-2xl object-contain bg-black/5" />
            ) : (
              <div className="flex min-h-48 items-center justify-center rounded-2xl bg-[var(--c-input)]"><ImageIcon size={28} /></div>
            )}
            {selected.characterName && <div className="ts-12 opacity-65">关联角色：{selected.characterName}</div>}
            <div className="flex items-center justify-between">
              <label className="ts-13 font-semibold">本次提示词</label>
              <button type="button" className="ui-link-btn flex items-center gap-1" onClick={copyPrompt}><Copy size={14} />复制</button>
            </div>
            <textarea
              value={promptDraft}
              onChange={event => setPromptDraft(event.target.value)}
              placeholder="这张图片没有保存提示词。"
              className="min-h-36 w-full resize-y rounded-xl border border-[var(--c-input-border)] bg-[var(--c-input)] p-3 ts-12 text-[var(--c-text)]"
            />
            {generationError && <p className="ts-11 text-red-500 whitespace-pre-wrap">{generationError}</p>}
            <div className="rounded-xl border border-[var(--c-panel-border)] bg-[var(--c-panel)] p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="ts-13 font-semibold">AI 提示词助手</span>
                <span className="ts-10 opacity-55">先优化预览，不会直接生图</span>
              </div>
              <textarea
                value={rewriteInstruction}
                onChange={event => setRewriteInstruction(event.target.value)}
                placeholder="想怎么调整？例如：更有电影感、改成广角室内构图、保留原本光线和物件……"
                className="min-h-16 w-full resize-y rounded-lg border border-[var(--c-input-border)] bg-[var(--c-input)] p-2 ts-11 text-[var(--c-text)]"
              />
              <button type="button" className="ui-btn ui-btn-outline w-full" onClick={askAIToRewritePrompt} disabled={rewriteBusy || !promptDraft.trim()}>
                {rewriteBusy ? "AI 正在整理提示词…" : "让 AI 帮我优化提示词"}
              </button>
              {rewriteError && <p className="ts-11 text-red-500 whitespace-pre-wrap">{rewriteError}</p>}
              {aiPromptSuggestion && (
                <div className="flex flex-col gap-2">
                  <label className="ts-12 font-semibold">AI 优化建议，可继续编辑</label>
                  <textarea
                    value={aiPromptSuggestion}
                    onChange={event => setAiPromptSuggestion(event.target.value)}
                    className="min-h-28 w-full resize-y rounded-lg border border-[var(--c-input-border)] bg-[var(--c-input)] p-2 ts-11 text-[var(--c-text)]"
                  />
                  <div className="flex gap-2">
                    <button type="button" className="ui-btn ui-btn-primary flex-1" onClick={() => { setPromptDraft(aiPromptSuggestion); setAiPromptSuggestion(""); }}>采用这版提示词</button>
                    <button type="button" className="ui-btn ui-btn-outline" onClick={() => setAiPromptSuggestion("")}>暂不采用</button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button type="button" className="ui-btn ui-btn-primary flex-1" onClick={savePrompt}>保存提示词</button>
              <button type="button" className="ui-btn ui-btn-outline flex-1" onClick={regenerateFromPrompt} disabled={regenerating || !promptDraft.trim()}>
                {regenerating ? "正在生成…" : "用此提示词重新生成"}
              </button>
              <button type="button" className="ui-btn ui-btn-outline" onClick={removeSelected}><Trash2 size={16} />移出相册</button>
            </div>
          </div>
        ) : (
          <>
            <div className="mb-4 flex gap-2 overflow-x-auto py-1">
              {FILTERS.map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`shrink-0 rounded-full border px-3 py-2 ts-11 ${filter === tab.id ? "border-[var(--c-text)] bg-[var(--c-text)] text-[var(--c-page-body-bg)]" : "border-[var(--c-panel-border)] opacity-70"}`}
                >{tab.label}</button>
              ))}
            </div>
            {visibleItems.length ? (
              <div className="grid grid-cols-3 gap-2">
                {visibleItems.map(item => (
                  <button key={item.id} type="button" onClick={() => openItem(item)} className="relative aspect-square overflow-hidden rounded-xl bg-[var(--c-input)] text-left">
                    {urls[item.id] ? <img src={urls[item.id]} alt="" className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center"><ImageIcon size={20} /></div>}
                    <span className="absolute inset-x-0 bottom-0 bg-black/55 px-1.5 py-1 text-[10px] text-white">{sourceLabel(item.source)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex min-h-56 flex-col items-center justify-center gap-2 text-center opacity-55">
                <ImageIcon size={30} />
                <p className="ts-13">这里还没有照片</p>
                <p className="ts-11">生成图片或在聊天中收发照片后，会自动归档。</p>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
