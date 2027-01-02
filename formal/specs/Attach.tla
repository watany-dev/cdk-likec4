---- MODULE Attach ----
\* The loop of `attach` in src/core/attach.ts that settles which element each accessory folds into.
\* Accessories are 1..A and other elements A+1..A+O. users[a] are the elements that use a, and
\* can[a] those whose type may own it: with AnyOwner, all of them, as for a security group.
EXTENDS Integers, FiniteSets
CONSTANTS A, O, AnyOwner, MaxRound
VARIABLES users, can, owner, round, done
vars == <<users, can, owner, round, done>>

Acc == 1..A
N == 1..(A + O)
Lists == {f \in [Acc -> SUBSET N] : \A a \in Acc : a \notin f[a]}

Final(o, u) == IF u \in Acc /\ o[u] # 0 THEN o[u] ELSE u
Ends(o, a) == {Final(o, u) : u \in users[a]}
Folds(o, a) == Cardinality(Ends(o, a)) = 1 /\ a \notin Ends(o, a) /\ Ends(o, a) \subseteq can[a]
Chosen(o) == [a \in Acc |-> IF Folds(o, a) THEN CHOOSE x \in Ends(o, a) : TRUE ELSE 0]
Settle(c) == [a \in Acc |-> IF c[a] \in Acc /\ c[c[a]] # 0 THEN 0 ELSE c[a]]

Init == /\ users \in Lists
        /\ can \in IF AnyOwner THEN {[a \in Acc |-> N \ {a}]} ELSE Lists
        /\ owner = [a \in Acc |-> 0] /\ round = 0 /\ done = FALSE
Step == /\ ~done
        /\ LET next == Settle(Chosen(owner)) IN owner' = next /\ done' = (next = owner)
        /\ round' = round + 1
        /\ UNCHANGED <<users, can>>
Next == Step \/ (done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

\* The loop is deterministic, so running past every answer it can give means that it never ends.
Terminates == round <= MaxRound
\* INV-19: an accessory folds into an element that does not fold away itself.
OwnersStay == done => \A a \in Acc : owner[a] \in Acc => owner[owner[a]] = 0
====
