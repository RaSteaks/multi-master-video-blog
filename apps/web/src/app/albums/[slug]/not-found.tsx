import NotFound from "@/app/not-found";
import { DraftAlbum } from "@/components/DraftAlbum";

/** Visitors get the site's 404; the author gets the draft album's workspace. */
export default function AlbumNotFound() {
  return (
    <DraftAlbum>
      <NotFound />
    </DraftAlbum>
  );
}
