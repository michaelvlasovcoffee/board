"use client";

import { useEditor, useValue } from "tldraw";

// T4.2 — the presence roster of ACTIVE collaborators (AC-4.2). WHEN a user joins or leaves a board THE
// SYSTEM SHALL update this list for everyone on the board within ~1s.
//
// tldraw ships NO roster UI (only live cursors, T4.1), so this is a real component — but it adds ZERO
// new sources of truth: it READS presence that useSync already broadcasts (ADR-0014). Presence is
// EPHEMERAL (CONVENTIONS §7) — nothing here is persisted, and the sync server stays the only writer of
// canvas state.
//
// REACTIVITY: <PresenceList> is rendered as a child of the always-mounted <Tldraw> (BoardCanvas /
// ADR-0013), so useEditor() resolves to the live Editor. The roster is derived with useValue(), tldraw's
// hook that re-runs its compute fn whenever any SIGNAL it reads changes and re-renders the component —
// so a peer joining or leaving updates the roster automatically, no manual subscription or timer.
//
// WHO IS A MEMBER:
//   • peers come from editor.getCollaborators() — deliberately NOT getCollaboratorsOnCurrentPage():
//     the latter filters to peers on the SAME tldraw page, so a collaborator who scrolls to another
//     page would vanish from the roster though they're still an active collaborator. getCollaborators()
//     returns one (latest) presence record per peer userId and already EXCLUDES self (its query is
//     `userId neq self`), so a returned collaborator is necessarily a distinct peer.
//   • self is added explicitly from editor.user (a board always has at least the local user, so self is
//     always present). NOTE: self CANNOT collide with a peer here — peer presence ids are the
//     `user:`-prefixed form (`createUserId(prefs.id)`) while `editor.user.getId()` is the RAW prefs id,
//     a different id-space — AND getCollaborators() already excludes self. The `seen` set below is a
//     purely defensive guard against a DUPLICATE PEER record, not a self-vs-peer dedup.
// Each member contributes a NAME + COLOR row (AC-4.2). userId is the stable React key.

type RosterMember = {
  /** tldraw user id (`user:`-prefixed); unique per collaborator — React key and dedupe key. */
  userId: string;
  /** Display name carried in presence / user preferences. */
  name: string;
  /** Presence color (#hex); the swatch tint that matches this user's live cursor. */
  color: string;
  /** True for the local user — always present, and labelled so it's clear which row is "me". */
  isSelf: boolean;
};

export function PresenceList(): React.ReactElement {
  const editor = useEditor();

  // Reactive roster: self + each peer, deduped by userId. useValue re-runs this whenever the signals it
  // reads change — editor.user.* (self id/name/color) and the instance_presence query behind
  // getCollaborators() (peers join/leave) — so the list updates on join/leave without any manual wiring.
  const roster = useValue<RosterMember[]>("presence-roster", () => {
    const self: RosterMember = {
      userId: editor.user.getId(),
      name: editor.user.getName(),
      color: editor.user.getColor(),
      isSelf: true,
    };
    // self first (always present), then each peer. getCollaborators() already excludes self and returns
    // one record per peer userId; `seen` is a defensive guard against a duplicate PEER record only (it
    // can never suppress a peer on self's account — see the id-space note above).
    const members: RosterMember[] = [self];
    const seen = new Set<string>([self.userId]);
    for (const c of editor.getCollaborators()) {
      if (seen.has(c.userId)) continue;
      seen.add(c.userId);
      members.push({ userId: c.userId, name: c.userName, color: c.color, isSelf: false });
    }
    return members;
  }, [editor]);

  return (
    <aside
      data-testid="presence-list"
      aria-label="Active collaborators"
      className="absolute top-2 right-2 z-50 flex max-w-[14rem] flex-col gap-1 rounded-lg bg-background/80 p-2 shadow backdrop-blur"
    >
      <ul className="flex flex-col gap-1">
        {roster.map((member) => (
          <li
            key={member.userId}
            data-testid="presence-member"
            className="flex items-center gap-2 text-sm"
          >
            <span
              data-testid="presence-member-color"
              aria-hidden="true"
              className="h-3 w-3 shrink-0 rounded-full"
              style={{ backgroundColor: member.color }}
            />
            <span className="truncate">
              {member.name}
              {member.isSelf ? <span className="text-foreground/50"> (you)</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </aside>
  );
}
