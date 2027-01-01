/- The local handoff safety argument, independent of the TLC chain bound.
   Inputs are numbered in commit order. An ordinal stands for a fresh pair
   of immutable input/reply IDs. The SQLite and host traces check this premise.
   The independent Drain argument below tracks output and process loss. -/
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

-- A stable finite chain with all edges visible can be read to its tail.
-- The number of hops comes from the actual chain, with no delegation bound.
def follow (s : Slot) (i : Nat) : Nat → Nat
  | 0 => i
  | n+1 => match s.next i with
    | none => i
    | some j => follow s j n

theorem reachesTail {s : Slot} (hs : ordered s) (i n : Nat) (remaining : i+n = s.bound) :
    follow s i n = s.bound := by
  induction n generalizing i with
  | zero => simpa [follow] using remaining
  | succ n ih =>
    have before : i < s.bound := by omega
    simp [follow, hs.2.2 i, before]
    exact ih (i+1) (by omega)

-- For one reply epoch, update IDs survive retries. Committing an ID and
-- consuming it from memory are separate steps. Rejecting a bad update
-- still allows its siblings to persist, but disables success for this epoch.
abbrev IDs := Nat → Prop

-- The reply may already be open, or its first write has to install the
-- captured input ID. An ACK only observes persistence of an update ID.
inductive Drain (owner : Nat) (required : IDs) : IDs → IDs → Option Nat → Bool → Bool → Prop where
  | start (opened : Bool) :
      Drain owner required required (fun _ => False) (if opened then some owner else none) true false
  | write {q s link live} (i : Nat) : Drain owner required q s link live false →
      Drain owner required q (fun j => s j ∨ j = i) (some (link.getD owner)) live false
  | ack {q s link live} (i : Nat) : Drain owner required q s link live false → s i →
      Drain owner required (fun j => q j ∧ j ≠ i) s link live false
  | reject {q s link live} (i : Nat) : Drain owner required q s link live false →
      Drain owner required (fun j => q j ∧ j ≠ i) s link false false
  | confirm {q s link} : Drain owner required q s link true false → (∀ i, ¬ q i) →
      Drain owner required q s link true true
  | crash {q s link live success} : Drain owner required q s link live success →
      Drain owner required (fun _ => False) s link false success

theorem linked {owner required q s link live success} (h : Drain owner required q s link live success) :
    (link = none ∨ link = some owner) ∧ (∀ i, s i → link = some owner) := by
  induction h with
  | start opened => cases opened <;> simp
  | write _ _ ih => rcases ih.1 with old | old <;> simp [old]
  | ack _ _ _ ih => exact ih
  | reject _ _ ih => exact ih
  | confirm _ _ ih => exact ih
  | crash _ ih => exact ih

-- No bound on the batch count, order, duplicate writes or lost receipts.
-- A restart loses memory and cannot create a new success from an empty queue.
theorem coverage {owner required q s link live success} (h : Drain owner required q s link live success)
    (i : Nat) (wanted : required i) :
    (live = true → q i ∨ s i) ∧ (success = true → s i) := by
  induction h with
  | start _ => exact ⟨fun _ => .inl wanted, by simp⟩
  | write _ _ ih =>
    exact ⟨fun ok => (ih.1 ok).imp_right Or.inl, by simp⟩
  | ack j _ saved ih =>
    refine ⟨fun ok => ?_, by simp⟩
    by_cases eq : i = j
    · exact .inr (eq.symm ▸ saved)
    · exact (ih.1 ok).imp_left (fun p => ⟨p, eq⟩)
  | reject => simp
  | confirm _ empty ih =>
    exact ⟨ih.1, fun _ => (ih.1 rfl).resolve_left (empty i)⟩
  | crash _ ih => exact ⟨by simp, ih.2⟩

theorem successCoversOutput {owner required q s link live} (h : Drain owner required q s link live true) :
    ∀ i, required i → s i ∧ link = some owner := by
  intro i wanted
  have saved := (coverage h i wanted).2 rfl
  exact ⟨saved, (linked h).2 i saved⟩

end TurnHandoff
