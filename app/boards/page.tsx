import { BoardsView } from "@/components/BoardsView";

// T1.3 — /boards, the app's real entry point (AC-1.2). The list is scoped to THIS browser's KNOWN
// board ids (capability-URL model, ADR-0008): a global server-side list would leak every board's
// capability id. So the data is fetched CLIENT-side (GET /api/boards?ids=…) by the 'use client'
// <BoardsView/>, and this route is just a thin shell. No DB import here — the server-only/DB boundary
// lives behind the API.
export default function BoardsPage() {
  return <BoardsView />;
}
