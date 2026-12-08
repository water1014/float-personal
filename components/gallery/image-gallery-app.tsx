"use client";

import { PageShell } from "@/components/ui/page-shell";
import { ImageGalleryPage } from "./image-gallery-page";

export function ImageGalleryApp({ onClose }: { onClose: () => void }) {
  return (
    <PageShell title="" onBack={onClose}>
      <ImageGalleryPage />
    </PageShell>
  );
}
