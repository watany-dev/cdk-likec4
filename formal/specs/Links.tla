---- MODULE Links ----
\* References through the Parameters and Outputs of two nested stacks, resolved by `resolveStacks` in
\* src/core/cross-stack.ts (all) and by `linkedPaths` in src/core/attach.ts (add).
\* Resources are 1 and 2 of the parent and 11 and 12 of the nested stacks; 21 and 22 are the nested
\* stacks' parameters, 31 and 32 their outputs. val[k] is what the value of k names.
EXTENDS Integers, FiniteSets, Sequences
VARIABLES val, all, add, i, allDone, addDone, changed
vars == <<val, all, add, i, allDone, addDone, changed>>

Res == {1, 2, 11, 12}
Keys == {21, 22, 31, 32}
Nothing == [k \in Keys |-> 0]
Grow(s) == s \cup UNION {val[x] : x \in s \cap Keys}
Reach(k) == Grow(Grow(Grow(Grow(val[k]))))

Init == /\ \E p1, p2 \in SUBSET {1, 2, 31, 32}, o1 \in SUBSET {11, 21}, o2 \in SUBSET {12, 22} :
             val = [k \in Keys |-> CASE k = 21 -> p1 [] k = 22 -> p2 [] k = 31 -> o1 [] OTHER -> o2]
        \* `resolveStacks` stops with an error on a cycle (INV-56).
        /\ \A k \in Keys : k \notin Reach(k)
        /\ all = Nothing /\ add = Nothing
        /\ i = 1 /\ allDone = FALSE /\ addDone = FALSE /\ changed = FALSE

At(m, x) == IF x \in Res THEN x ELSE m[x]
\* The one element that the value names through what is resolved so far.
Only(m, k) == LET s == {At(m, x) : x \in val[k]} \ {0} IN
  IF Cardinality(s) = 1 THEN CHOOSE x \in s : TRUE ELSE 0

ResolveStacks == /\ ~allDone
                 /\ all' = [k \in Keys |-> Only(all, k)] /\ allDone' = (all' = all)
                 /\ UNCHANGED <<val, add, i, addDone, changed>>
Order == <<21, 31, 22, 32>>
LinkedPaths == /\ allDone /\ ~addDone
               /\ LET k == Order[i]
                      v == IF add[k] # 0 THEN add[k] ELSE Only(add, k)
                      c == changed \/ v # add[k] IN
                  /\ add' = [add EXCEPT ![k] = v]
                  /\ IF i < Len(Order) THEN i' = i + 1 /\ changed' = c /\ UNCHANGED addDone
                     ELSE i' = 1 /\ changed' = FALSE /\ addDone' = ~c
               /\ UNCHANGED <<val, all, allDone>>
Next == ResolveStacks \/ LinkedPaths \/ (addDone /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(ResolveStacks \/ LinkedPaths)

Named(k) == LET s == Reach(k) \cap Res IN IF Cardinality(s) = 1 THEN CHOOSE x \in s : TRUE ELSE 0
Ends == <>addDone
\* What resolves is an element that the value names.
Sound == \A k \in Keys : all[k] \in Reach(k) \cup {0} /\ add[k] \in Reach(k) \cup {0}
SameAnswer == addDone => add = all
ExactlyOne == allDone => all = [k \in Keys |-> Named(k)]
====
