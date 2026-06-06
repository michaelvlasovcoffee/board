import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T4.2 — the wiring contract for <PresenceList>, the roster of ACTIVE collaborators (AC-4.2).
//
// The REALTIME half of AC-4.2 ("a peer JOIN/LEAVE updates the list for everyone within 1s") is a live
// WebSocket + two-context behaviour that happy-dom cannot exercise — that is proven by the two-context
// Playwright gate (e2e/presence-list.spec.ts). Here we mock `tldraw` and assert ONLY the pure roster
// derivation this component owns, against a fake editor we drive directly:
//   • the roster is self + every peer, ONE row per distinct peer userId (peers come from
//     editor.getCollaborators(), self is added explicitly); a duplicate PEER record is deduped;
//   • each row shows that member's NAME and COLOR (AC-4.2: "a name + color row");
//   • SELF is always present (a board always has at least the local user) and appears exactly once
//     (it is added explicitly, once — NOT via self-vs-peer dedup, which can't fire: self's raw prefs id
//     and a peer's `user:`-prefixed presence id are different id-spaces, and getCollaborators() excludes
//     self anyway);
//   • when editor.getCollaborators() changes (a peer LEAVES), that peer's row is dropped.
//
// We read peers via editor.getCollaborators() — NOT getCollaboratorsOnCurrentPage(): the latter filters
// to peers on the SAME tldraw page, so a collaborator who navigates to another page would vanish from
// the roster even though they are still an active collaborator on the board. getCollaborators() already
// excludes self (its query is `userId neq self`) and dedups per userId, so the roster is self + those.

// A minimal stand-in for a tldraw presence record (the fields the roster reads). The real records carry
// many more fields; the component only needs userId/userName/color, so the fake provides just those.
type FakeCollaborator = { userId: string; userName: string; color: string };

// A fake editor exposing only the surface <PresenceList> touches: the reactive `user` (self id/name/
// color) and getCollaborators() (peers, self-excluded). `collaborators` is mutable so a test can model
// a peer leaving and re-render.
type FakeEditor = {
  user: { getId: () => string; getName: () => string; getColor: () => string };
  getCollaborators: () => FakeCollaborator[];
};

let collaborators: FakeCollaborator[] = [];

const SELF = {
  // editor.user.getId() returns the RAW preferences id (NO `user:` prefix) — unlike a peer's presence
  // userId, which is the `user:`-prefixed form. Using a realistic raw id here keeps the dedup test honest.
  id: "self0000000000000000s",
  name: "Self User",
  color: "#02B1CC",
};

const fakeEditor: FakeEditor = {
  user: {
    getId: () => SELF.id,
    getName: () => SELF.name,
    getColor: () => SELF.color,
  },
  getCollaborators: () => collaborators,
};

// Mock `tldraw`: useEditor returns our fake editor; useValue is the real-lib contract reduced to "run
// the compute fn now and return its value" (the real useValue re-runs the fn and subscribes to the
// signals it reads — for a render-time assertion, invoking it per render is the faithful, minimal
// stand-in). The component imports ONLY useEditor + useValue from tldraw, so this is the whole surface.
vi.mock("tldraw", () => ({
  useEditor: () => fakeEditor,
  useValue: (_name: string, fn: () => unknown, _deps: unknown[]) => fn(),
}));

const { PresenceList } = await import("@/components/PresenceList");

// One peer, deterministic name + color, with a `user:`-prefixed id like tldraw's real presence userId.
const ALICE: FakeCollaborator = {
  userId: "user:alice00000000000000aa",
  userName: "Alice",
  color: "#FF802B",
};
const BOB: FakeCollaborator = {
  userId: "user:bob000000000000000bbb",
  userName: "Bob",
  color: "#7B66DC",
};

function members(): HTMLElement[] {
  return screen.queryAllByTestId("presence-member");
}

beforeEach(() => {
  collaborators = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("PresenceList", () => {
  it("always shows self, even with no peers", () => {
    render(<PresenceList />);
    const rows = members();
    expect(rows).toHaveLength(1);
    expect(within(rows[0] as HTMLElement).getByText(SELF.name)).toBeInTheDocument();
  });

  it("renders one row per member: self + each peer", () => {
    collaborators = [ALICE, BOB];
    render(<PresenceList />);
    expect(members()).toHaveLength(3);
    expect(screen.getByText(SELF.name)).toBeInTheDocument();
    expect(screen.getByText(ALICE.userName)).toBeInTheDocument();
    expect(screen.getByText(BOB.userName)).toBeInTheDocument();
  });

  it("shows each member's name AND color (a name + color row)", () => {
    collaborators = [ALICE];
    render(<PresenceList />);
    // The peer's row carries the peer's name and a color swatch tinted with the peer's color.
    const aliceRow = screen.getByText(ALICE.userName).closest("[data-testid='presence-member']");
    expect(aliceRow).not.toBeNull();
    const swatch = within(aliceRow as HTMLElement).getByTestId("presence-member-color");
    // Color is applied (as a style) so peers are visually distinguishable by their presence color.
    expect(swatch).toHaveStyle({ backgroundColor: ALICE.color });
  });

  it("shows self exactly once (self is added once, never duplicated by a peer)", () => {
    // self is added explicitly, so it's one row. A peer can't collide with it: real peer ids are
    // `user:`-prefixed while self's id is raw, and getCollaborators() excludes self. With one real peer,
    // the roster is exactly self + that peer, and self's name appears exactly once.
    collaborators = [ALICE];
    render(<PresenceList />);
    expect(members()).toHaveLength(2);
    expect(screen.getAllByText(SELF.name)).toHaveLength(1);
  });

  it("dedupes a DUPLICATE PEER record (one row per distinct peer userId; first wins)", () => {
    // getCollaborators() returns one record per peer in practice; this pins the actual purpose of the
    // `seen` guard: if a duplicate peer userId ever appeared, the roster still shows that peer once.
    collaborators = [ALICE, { ...ALICE, userName: "Alice (stale duplicate)" }];
    render(<PresenceList />);
    // self + Alice (once) = 2 rows; the first record wins, the stale duplicate is dropped.
    expect(members()).toHaveLength(2);
    expect(screen.getByText(ALICE.userName)).toBeInTheDocument();
    expect(screen.queryByText("Alice (stale duplicate)")).not.toBeInTheDocument();
  });

  it("drops a peer's row when they leave (getCollaborators no longer returns them)", () => {
    collaborators = [ALICE, BOB];
    const { rerender } = render(<PresenceList />);
    expect(members()).toHaveLength(3);
    expect(screen.getByText(BOB.userName)).toBeInTheDocument();

    // Bob leaves: the live collaborators set no longer includes him.
    collaborators = [ALICE];
    rerender(<PresenceList />);

    expect(members()).toHaveLength(2);
    expect(screen.queryByText(BOB.userName)).not.toBeInTheDocument();
    // Self and the remaining peer are still shown.
    expect(screen.getByText(SELF.name)).toBeInTheDocument();
    expect(screen.getByText(ALICE.userName)).toBeInTheDocument();
  });
});
