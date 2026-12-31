/- The local handoff safety argument, independent of the TLC chain bound.
   Inputs are numbered in commit order. An ordinal stands for a fresh pair
   of immutable input/reply IDs. The SQLite and host traces check this premise.
   Failure, delivery, output flushing and retries are stutters here. -/
namespace TurnHandoff

structure Slot where
  owner : Nat
  bound : Nat
  visible : Nat
  next : Nat → Option Nat
  stopped : Bool

def initial (owner : Nat) : Slot := ⟨owner, 0, 0, fun _ => none, false⟩

def ordered (s : Slot) : Prop :=
  s.visible ≤ s.bound ∧ s.bound ≤ s.visible + 1 ∧
  ∀ i, s.next i = if i < s.bound then some (i+1) else none

def commit (s : Slot) : Slot :=
  { s with bound := s.bound + 1,
           next := fun i => if i = s.bound then some (i+1) else s.next i }

def ticket (s : Slot) (reply : Nat) : Option Nat :=
  if s.visible = reply then some s.owner else none

inductive Run (s : Slot) : Slot → Prop where
  | start : Run s s
  | adopt {t} : Run s t → t.visible = t.bound → t.stopped = false → Run s (commit t)
  | publish {t} : Run s t → Run s {t with visible := t.bound}
  | pause {t r} : Run s t → ticket t r = some t.owner → Run s {t with stopped := true}

theorem validStart (e) : ordered (initial e) := by simp [ordered, initial]

-- Every previously committed pair has precisely its original edge. Among
-- committed pairs only the bound tail has no successor.
theorem chain {s t} (h : Run s t) (hs : ordered s) :
    ordered t ∧ t.owner = s.owner ∧ s.visible ≤ t.visible ∧
    (s.stopped = true → t.stopped = true ∧ t.bound = s.bound) := by
  induction h with
  | start => exact ⟨hs, rfl, Nat.le_refl _, fun p => ⟨p,rfl⟩⟩
  | @adopt t _ exposed openSlot ih =>
    obtain ⟨⟨_, _, edges⟩, owner, mono, held⟩ := ih
    refine ⟨⟨?_, ?_, ?_⟩,owner,mono,?_⟩
    · simp [commit, exposed]
    · simp [commit, exposed]
    · intro i
      simp only [commit, edges]
      split <;> split <;> first | rfl | omega | (split <;> first | rfl | omega)
    · intro stopped
      have := (held stopped).1
      simp_all
  | publish _ ih =>
    obtain ⟨⟨lo, _, edges⟩, owner, mono, held⟩ := ih
    exact ⟨⟨Nat.le_refl _,Nat.le_succ _,edges⟩,owner,Nat.le_trans mono lo,held⟩
  | pause _ _ ih =>
    exact ⟨ih.1,ih.2.1,ih.2.2.1,fun p => ⟨rfl,(ih.2.2.2 p).2⟩⟩

-- Validate the exposed reply once. Publication cannot redirect a ticket
-- to a different execution, and a stale target never becomes valid again.
theorem target {s t} (h : Run s t) (hs : ordered s) (r other : Nat) (fresh : other ≠ t.owner) :
    ticket s s.visible = some t.owner ∧ ticket s s.visible ≠ some other ∧
    (r < s.visible → ticket t r = none) := by
  obtain ⟨_, same, mono, _⟩ := chain h hs
  refine ⟨by simp [ticket,same], ?_, ?_⟩
  · simp [ticket, ← same, Ne.symm fresh]
  · intro late
    simp [ticket, show t.visible ≠ r by omega]

end TurnHandoff
