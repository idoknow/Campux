import { createContext, useContext } from "react";

export type PostImage = {
  kind?: "image";
  key?: string;
  url?: string;
  fileName?: string;
  contentType?: string;
};

export type ImageLightbox = (images: PostImage[], index: number, title: string) => void;

export const ImageLightboxContext = createContext<ImageLightbox | null>(null);

export function useImageLightbox(): ImageLightbox {
  const open = useContext(ImageLightboxContext);
  return open ?? (() => undefined);
}

export function QZoneCommentImages({ images, title = "评论图片" }: { images?: string[] | undefined; title?: string }) {
  const openLightbox = useImageLightbox();
  if (!images || images.length === 0) {
    return null;
  }
  const previewImages: PostImage[] = images.map((src) => ({ url: src }));
  return (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {images.map((src, index) => (
        <button
          key={`${src}-${index}`}
          type="button"
          onClick={() => openLightbox(previewImages, index, title)}
          className="block size-16 overflow-hidden rounded-md border border-slate-200 bg-slate-100 transition hover:ring-2 hover:ring-blue-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          aria-label={`查看${title} ${index + 1}`}
        >
          <img
            src={src}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            className="size-full object-cover"
          />
        </button>
      ))}
    </div>
  );
}
