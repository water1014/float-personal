"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Album, ArrowLeft, Check, Copy, Download, Grid2X2, Image as ImageIcon, Images,
  MessageCircle, Search, Sparkles, Trash2, UserRound, X,
} from "lucide-react";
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
type GalleryTab = "photos" | "albums" | "search";

const FILTERS: Array<{ id: GalleryFilter; label: string }> = [
  { id: "all", label: "全部照片" },
  { id: "generated", label: "AI 生成" },
  { id: "user-sent", label: "我发出的" },
  { id: "character-sent", label: "角色发来的" },
];

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const itemDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (itemDay === startOfDay) return "今天";
  if (itemDay === startOfDay - 86400000) return "昨天";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
}

function sourceLabel(source: ImageGallerySource): string {
  return source === "generated" ? "AI 生成" : source === "user-sent" ? "我发出的" : "角色发来的";
}

export function ImageGalleryPage() {
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [tab, setTab] = useState<GalleryTab>("photos");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ImageGalleryItem[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<ImageGalleryItem | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [promptDraft, setPromptDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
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

  const visibleItems = useMemo(() => {
    const sourceItems = filter === "all" ? items : items.filter(item => item.source === filter);
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return sourceItems;
    return sourceItems.filter(item =>
      [item.fileName, item.characterName, item.caption, item.note, item.prompt, sourceLabel(item.source)]
        .some(value => value?.toLocaleLowerCase().includes(normalized)),
    );
  }, [filter, items, query]);

  const groupedItems = useMemo(() => {
    const groups = new Map<string, ImageGalleryItem[]>();
    for (const item of visibleItems) {
      const label = dayLabel(item.createdAt);
      groups.set(label, [...(groups.get(label) ?? []), item]);
    }
    return [...groups.entries()];
  }, [visibleItems]);

  const openItem = (item: ImageGalleryItem) => {
    if (selectionMode) {
      setSelectedIds(current => current.includes(item.id) ? current.filter(id => id !== item.id) : [...current, item.id]);
      return;
    }
    setSelected(item);
    setPromptDraft(item.prompt || "");
    setNoteDraft(item.note || "");
    setAiPromptSuggestion("");
    setRewriteInstruction("");
    setRewriteError("");
    setGenerationError("");
  };

  const saveNote = () => {
    if (!selected) return;
    updateImageGalleryItem(selected.id, { note: noteDraft });
    setSelected({ ...selected, note: noteDraft });
    refresh();
  };

  const downloadSelected = async () => {
    if (!selected) return;
    const fallbackName = selected.fileName || `float-photo-${selected.id}`;
    const safeName = fallbackName.replace(/[\\/:*?"<>|]+/g, "_").trim() || "float-photo";
    try {
      let blob: Blob | null = null;
      if (isMediaStoreRef(selected.mediaRef)) {
        const media = await loadMediaBlob(selected.mediaRef);
        blob = media?.blob || null;
      } else {
        const response = await fetch(selected.mediaRef);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        blob = await response.blob();
      }
      if (!blob) throw new Error("图片原文件暂时无法读取");
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = safeName.includes(".") ? safeName : `${safeName}.${(blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg")}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      if (!isMediaStoreRef(selected.mediaRef)) {
        const anchor = document.createElement("a");
        anchor.href = selected.mediaRef;
        anchor.download = safeName;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } else {
        setGenerationError("原图下载失败，请确认图片仍保存在本机缓存中。");
      }
    }
  };

  const savePrompt = () => {
    if (!selected) return;
    updateImageGalleryItem(selected.id, { prompt: promptDraft });
    setSelected({ ...selected, prompt: promptDraft });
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

  const removeSelectedBatch = () => {
    selectedIds.forEach(removeImageGalleryItem);
    setSelectedIds([]);
    setSelectionMode(false);
    refresh();
  };

  const albums = [
    { id: "generated" as GalleryFilter, title: "AI 生成", subtitle: "创作与灵感", icon: Sparkles, count: items.filter(item => item.source === "generated").length },
    { id: "user-sent" as GalleryFilter, title: "我发出的", subtitle: "分享过的照片", icon: UserRound, count: items.filter(item => item.source === "user-sent").length },
    { id: "character-sent" as GalleryFilter, title: "角色发来的", subtitle: "聊天中的影像", icon: MessageCircle, count: items.filter(item => item.source === "character-sent").length },
  ];

  const photoGrid = (list: ImageGalleryItem[]) => (
    <div className="grid grid-cols-3 gap-[3px] sm:gap-1.5">
      {list.map(item => (
        <button
          key={item.id}
          type="button"
          onClick={() => openItem(item)}
          className="relative aspect-square overflow-hidden rounded-[4px] bg-[var(--c-input)] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--c-text)]"
          aria-label={selectionMode ? `选择${item.fileName || "照片"}` : `查看${item.fileName || "照片"}`}
        >
          {urls[item.id]
            ? <img src={urls[item.id]} alt={item.fileName || ""} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 hover:scale-[1.025]" />
            : <span className="flex h-full items-center justify-center opacity-40"><ImageIcon size={22} /></span>}
          {item.source === "generated" && <span className="absolute left-1.5 top-1.5 rounded-full bg-black/45 p-1 text-white"><Sparkles size={10} /></span>}
          {selectionMode && (
            <span className={`absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border ${selectedIds.includes(item.id) ? "border-white bg-white text-black" : "border-white/90 bg-black/15 text-transparent"}`}>
              <Check size={13} strokeWidth={2.5} />
            </span>
          )}
        </button>
      ))}
    </div>
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[var(--c-page-body-bg)] text-[var(--c-text)]">
      {selected ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--c-panel-border)] bg-[var(--c-page-body-bg)]/85 px-4 py-3 backdrop-blur-xl">
            <button type="button" onClick={() => setSelected(null)} className="flex items-center gap-1 text-sm opacity-80"><ArrowLeft size={18} />返回</button>
            <span className="text-xs opacity-55">{sourceLabel(selected.source)} · {new Date(selected.createdAt).toLocaleDateString("zh-CN")}</span>
            <div className="flex items-center gap-1">
              <button type="button" onClick={downloadSelected} className="rounded-full p-2 opacity-75" aria-label="下载原图"><Download size={17} /></button>
              <button type="button" onClick={removeSelected} className="rounded-full p-2 opacity-70" aria-label="删除照片"><Trash2 size={17} /></button>
            </div>
          </div>
          <div className="px-3 pb-8">
            <div className="flex min-h-[44vh] items-center justify-center overflow-hidden rounded-[26px] bg-[#090909] shadow-inner">
              {urls[selected.id]
                ? <img src={urls[selected.id]} alt={selected.fileName || "相册图片"} className="max-h-[62vh] w-full object-contain" />
                : <ImageIcon size={32} className="opacity-35" />}
            </div>
            <div className="flex items-center justify-between px-1 pb-2 pt-5">
              <div><p className="text-base font-semibold">{selected.characterName || selected.fileName || "照片详情"}</p><p className="mt-1 text-xs opacity-50">{new Date(selected.createdAt).toLocaleString("zh-CN")}</p></div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={downloadSelected} className="flex items-center gap-1 rounded-full border border-[var(--c-panel-border)] px-3 py-2 text-xs"><Download size={13} />下载原图</button>
                <button type="button" onClick={copyPrompt} className="flex items-center gap-1 rounded-full border border-[var(--c-panel-border)] px-3 py-2 text-xs"><Copy size={13} />复制提示词</button>
              </div>
            </div>
            {selected.source === "character-sent" && selected.caption && (
              <div className="mt-3 rounded-2xl border border-[var(--c-panel-border)] bg-[var(--c-panel)] p-3">
                <p className="mb-1 text-sm font-semibold">角色附带说明</p>
                <p className="whitespace-pre-wrap text-xs leading-relaxed opacity-75">{selected.caption}</p>
              </div>
            )}
            <div className="mt-3 flex flex-col gap-2 rounded-2xl border border-[var(--c-panel-border)] bg-[var(--c-panel)] p-3">
              <div className="flex items-center justify-between"><label className="text-sm font-semibold">{selected.source === "character-sent" ? "我的备注" : "照片备注"}</label><span className="text-[10px] opacity-45">仅保存在本机</span></div>
              <textarea value={noteDraft} onChange={event => setNoteDraft(event.target.value)} placeholder={selected.source === "character-sent" ? "给这张角色发来的照片写点备注……" : "记录这张照片的内容、灵感或说明……"} className="min-h-20 w-full resize-y rounded-xl border border-[var(--c-input-border)] bg-[var(--c-input)] p-3 text-xs text-[var(--c-text)] outline-none" />
              <button type="button" className="ui-btn ui-btn-outline w-full" onClick={saveNote}>保存备注</button>
            </div>
            <div className="mt-4 flex flex-col gap-2 rounded-2xl border border-[var(--c-panel-border)] bg-[var(--c-panel)] p-3">
              <div className="flex items-center justify-between"><label className="text-sm font-semibold">图片提示词</label><span className="text-[10px] opacity-45">可编辑</span></div>
              <textarea value={promptDraft} onChange={event => setPromptDraft(event.target.value)} placeholder="这张图片没有保存提示词。" className="min-h-32 w-full resize-y rounded-xl border border-[var(--c-input-border)] bg-[var(--c-input)] p-3 text-xs text-[var(--c-text)] outline-none" />
              <button type="button" className="ui-btn ui-btn-outline w-full" onClick={savePrompt}>保存提示词</button>
              {generationError && <p className="whitespace-pre-wrap text-xs text-red-500">{generationError}</p>}
              <div className="mt-2 border-t border-[var(--c-panel-border)] pt-3">
                <p className="mb-2 text-sm font-semibold">AI 提示词助手</p>
                <textarea value={rewriteInstruction} onChange={event => setRewriteInstruction(event.target.value)} placeholder="例如：更有电影感、改成广角构图，保留原本光线……" className="min-h-16 w-full resize-y rounded-xl border border-[var(--c-input-border)] bg-[var(--c-input)] p-3 text-xs text-[var(--c-text)] outline-none" />
                <button type="button" className="ui-btn ui-btn-outline mt-2 w-full" onClick={askAIToRewritePrompt} disabled={rewriteBusy || !promptDraft.trim()}>{rewriteBusy ? "AI 正在整理提示词…" : "让 AI 优化提示词"}</button>
                {rewriteError && <p className="mt-2 whitespace-pre-wrap text-xs text-red-500">{rewriteError}</p>}
                {aiPromptSuggestion && <div className="mt-3 flex flex-col gap-2"><textarea value={aiPromptSuggestion} onChange={event => setAiPromptSuggestion(event.target.value)} className="min-h-28 w-full rounded-xl border border-[var(--c-input-border)] bg-[var(--c-input)] p-3 text-xs text-[var(--c-text)]" /><button type="button" className="ui-btn ui-btn-primary w-full" onClick={() => { setPromptDraft(aiPromptSuggestion); setAiPromptSuggestion(""); }}>采用优化版本</button></div>}
              </div>
              <button type="button" className="ui-btn ui-btn-primary mt-2 w-full" onClick={regenerateFromPrompt} disabled={regenerating || !promptDraft.trim()}>{regenerating ? "正在生成…" : "用此提示词重新生成"}</button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="shrink-0 px-4 pb-3 pt-3">
            <div className="flex items-end justify-between">
              <div>
                <p className="text-[11px] font-medium tracking-[0.12em] opacity-40">{new Date().getFullYear()} 年</p>
                <h1 className="mt-1 text-[34px] font-bold leading-none tracking-[-0.045em]">{tab === "albums" ? "相簿" : tab === "search" ? "搜索" : "照片"}</h1>
                <p className="mt-2 text-xs opacity-50">共 {items.length} 张照片与影像</p>
              </div>
              <button type="button" onClick={() => { setSelectionMode(value => !value); setSelectedIds([]); }} className="rounded-full border border-[var(--c-panel-border)] px-3 py-2 text-xs font-medium">
                {selectionMode ? "完成" : "选择"}
              </button>
            </div>
            {tab === "photos" && (
              <div className="mt-4 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
                {FILTERS.map(option => (
                  <button key={option.id} type="button" onClick={() => setFilter(option.id)} className={`shrink-0 rounded-full px-3.5 py-2 text-xs transition-colors ${filter === option.id ? "bg-[var(--c-text)] text-[var(--c-page-body-bg)]" : "border border-[var(--c-panel-border)] bg-[var(--c-panel)] opacity-75"}`}>{option.label}</button>
                ))}
              </div>
            )}
            {tab === "search" && (
              <div className="mt-4 flex items-center gap-2 rounded-xl bg-[var(--c-input)] px-3 py-2.5">
                <Search size={16} className="opacity-45" />
                <input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索照片、角色或提示词" className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:opacity-40" />
                {query && <button type="button" onClick={() => setQuery("")} aria-label="清除搜索"><X size={15} /></button>}
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-24">
            {tab === "albums" ? (
              <div className="grid grid-cols-2 gap-3 pt-2">
                {albums.map(album => {
                  const Icon = album.icon;
                  const covers = items.filter(item => item.source === album.id).slice(0, 4);
                  return (
                    <button key={album.id} type="button" onClick={() => { setFilter(album.id); setTab("photos"); }} className="group overflow-hidden rounded-[22px] border border-[var(--c-panel-border)] bg-[var(--c-panel)] text-left transition-transform active:scale-[0.985]">
                      <div className="relative aspect-[1.42] overflow-hidden bg-[var(--c-input)] p-[2px]">
                        {covers.length ? (
                          <div className="grid h-full grid-cols-2 grid-rows-2 gap-[2px] overflow-hidden rounded-[17px]">
                            {covers.map((cover, index) => (
                              <div key={cover.id} className={covers.length === 1 ? "col-span-2 row-span-2" : "min-h-0 min-w-0 overflow-hidden"}>
                                {urls[cover.id] ? <img src={urls[cover.id]} alt="" className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]" /> : <div className="h-full w-full bg-[var(--c-input)]" />}
                              </div>
                            ))}
                            {covers.length === 2 && <div className="bg-[var(--c-input)]" />}
                            {covers.length === 3 && <div className="flex items-center justify-center bg-[var(--c-input)] text-xs opacity-35"><Icon size={18} /></div>}
                          </div>
                        ) : <div className="flex h-full items-center justify-center opacity-35"><Icon size={28} /></div>}
                        <span className="absolute bottom-2 right-2 rounded-full border border-white/15 bg-black/55 px-2.5 py-1 text-[10px] font-medium text-white backdrop-blur-md">{album.count}</span>
                      </div>
                      <div className="px-3 pb-3 pt-2.5"><p className="text-sm font-semibold tracking-tight">{album.title}</p><p className="mt-1 text-[11px] opacity-45">{album.subtitle}</p></div>
                    </button>
                  );
                })}
              </div>
            ) : visibleItems.length ? (
              <div className="pt-1">
                {groupedItems.map(([label, group]) => (
                  <section key={label} className="mb-5">
                    <div className="mb-2 flex items-center justify-between px-0.5">
                      <h2 className="text-[17px] font-semibold tracking-tight">{label}</h2>
                      <span className="text-[11px] opacity-40">{group.length} 项</span>
                    </div>
                    {photoGrid(group)}
                  </section>
                ))}
              </div>
            ) : (
              <div className="flex min-h-[42vh] flex-col items-center justify-center gap-3 text-center">
                <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--c-input)]"><Images size={27} className="opacity-45" /></div>
                <div><p className="text-sm font-medium">这里还没有照片</p><p className="mt-1 text-xs opacity-45">生成图片或在聊天中收发照片后，会自动归档。</p></div>
              </div>
            )}
          </div>

          {selectionMode && selectedIds.length > 0 && (
            <div className="absolute inset-x-3 bottom-[72px] z-20 flex items-center justify-between rounded-2xl border border-[var(--c-panel-border)] bg-[var(--c-panel)]/90 px-4 py-3 shadow-lg backdrop-blur-xl">
              <span className="text-xs">{selectedIds.length} 项已选择</span>
              <button type="button" onClick={removeSelectedBatch} className="flex items-center gap-1 text-xs text-red-500"><Trash2 size={14} />移出相册</button>
            </div>
          )}
          <nav className="absolute inset-x-3 bottom-3 z-10 grid grid-cols-3 rounded-2xl border border-[var(--c-panel-border)] bg-[var(--c-panel)]/85 p-1.5 shadow-lg backdrop-blur-2xl" aria-label="相册导航">
            <button type="button" onClick={() => setTab("photos")} className={`flex flex-col items-center gap-1 rounded-xl py-2 text-[10px] ${tab === "photos" ? "bg-[var(--c-input)] font-semibold" : "opacity-55"}`}><Grid2X2 size={17} />照片</button>
            <button type="button" onClick={() => setTab("albums")} className={`flex flex-col items-center gap-1 rounded-xl py-2 text-[10px] ${tab === "albums" ? "bg-[var(--c-input)] font-semibold" : "opacity-55"}`}><Album size={17} />相簿</button>
            <button type="button" onClick={() => setTab("search")} className={`flex flex-col items-center gap-1 rounded-xl py-2 text-[10px] ${tab === "search" ? "bg-[var(--c-input)] font-semibold" : "opacity-55"}`}><Search size={17} />搜索</button>
          </nav>
        </>
      )}
    </div>
  );
}
