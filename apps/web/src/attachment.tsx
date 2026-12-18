import { useEffect, useState } from "react";
import type { FileInfo } from "@cms/core/model";
import type { Sync } from "./sync";

export function Attachment({
  sync,
  file,
  preview = false,
}: {
  sync: Sync;
  file: FileInfo;
  preview?: boolean;
}) {
  const [local, set] = useState<string>();
  useEffect(() => {
    if (!sync.guest) return;
    let active = true,
      url: string | undefined;
    void sync
      .localFile(file.id)
      .then((blob) => {
        if (active)
          set(
            (url = URL.createObjectURL(
              blob.slice(0, blob.size, file.mediaType),
            )),
          );
      })
      .catch(() => {
        if (active) set("");
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [sync, file.id]);
  const url = sync.guest
    ? local
    : sync.online
      ? "/api/v1" +
        sync.path +
        "/items/" +
        file.itemId +
        "/attachments/" +
        file.id
      : undefined;
  return (
    <>
      {preview && url && file.mediaType.startsWith("image/") && (
        <img loading="lazy" alt={file.originalName} src={url} />
      )}
      <a
        href={url || undefined}
        download={sync.guest ? file.originalName : undefined}
      >
        {file.originalName}
      </a>
      {local === "" && <small>File unavailable</small>}
      {preview && (
        <small>
          {file.mediaType} · {file.byteSize} bytes
          {!sync.online && " · Connect to download"}
        </small>
      )}
    </>
  );
}
