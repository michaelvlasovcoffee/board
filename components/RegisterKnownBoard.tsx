"use client";

import { useEffect } from "react";
import { addKnownBoardId } from "@/lib/boards/known";

// AC-1.2 / ADR-0008 — when a user opens a board (typically via a shared capability link), record its
// id as "known" to THIS browser so it appears in their /boards list afterwards. Renders nothing; the
// board page mounts it ONLY for boards that exist (after the notFound() guard), so a 404 visit never
// records a phantom id.
export function RegisterKnownBoard({ id }: { id: string }) {
  useEffect(() => {
    addKnownBoardId(id);
  }, [id]);
  return null;
}
