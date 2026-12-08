import { notFound } from "next/navigation";
import {
  AlbumGallery,
  type GalleryAlbum,
} from "@/components/AlbumGallery";
import {
  albumPictureSources,
  albumThumbSrcSet,
  assetUrl,
  getAlbum,
} from "@/lib/directus";
import { namedAlbumVersions } from "@/lib/album-versions";
import { siteConfig } from "@/lib/site-config";

type AlbumPageProps = {
  params: Promise<{ slug: string }>;
};

export async function generateMetadata({ params }: AlbumPageProps) {
  const { slug } = await params;
  const album = await getAlbum(slug);
  if (!album) return {};
  const coverId = album.cover_image || album.photos?.[0]?.sdr_image || null;
  const cover = assetUrl(coverId, "album-cover");
  return {
    title: `${album.title} — ${siteConfig.title}`,
    description: album.description || `${album.title} 相簿`,
    openGraph: {
      title: album.title,
      description: album.description || undefined,
      type: "website" as const,
      images: cover ? [cover] : [],
    },
  };
}

export default async function AlbumPage({ params }: AlbumPageProps) {
  const { slug } = await params;
  const album = await getAlbum(slug);
  if (!album) notFound();

  const initialAlbum: GalleryAlbum = {
    id: album.id,
    title: album.title,
    slug: album.slug,
    description: album.description || "",
    coverImage: album.cover_image,
    published: true,
    photos: (album.photos ?? []).map((photo) => {
      const sources = albumPictureSources(photo);
      if (!sources.thumbnail || !sources.sdr) {
        throw new Error(`Album photo ${photo.id} is missing its required SDR file.`);
      }
      return {
        id: photo.id,
        sdrImage: photo.sdr_image!,
        versions: namedAlbumVersions((photo.renditions ?? []).map(row => ({
          file: row.file, name: row.version_name, tags: row.tags
        }))),
        hdrImage: photo.hdr_image,
        hlgImage:
          photo.renditions?.find((rendition) => rendition.kind === "hlg")?.file ??
          null,
        thumbnailUrl: sources.thumbnail,
        thumbnailSrcSet: albumThumbSrcSet(
          photo.sdr_image,
          photo.sdr_dimensions,
        ),
        width: photo.sdr_dimensions?.width ?? null,
        height: photo.sdr_dimensions?.height ?? null,
        sdrUrl: sources.sdr,
        hdrUrl: sources.hdr,
        hlgUrl: sources.hlg,
        caption: photo.caption || "",
        altText: photo.alt_text || "",
        hdrTransfer: photo.hdr_transfer,
        hdrPrimaries: photo.hdr_primaries,
        hdrBitDepth: photo.hdr_bit_depth,
        filmStock: photo.film_stock,
        filmProcess: photo.film_process,
        filmScanner: photo.film_scanner,
        filmFrameFormat: photo.film_frame_format,
        published: true,
        sortOrder: photo.sort_order ?? 0,
      };
    }),
  };

  return <AlbumGallery initialAlbum={initialAlbum} />;
}
