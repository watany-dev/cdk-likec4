---- MODULE Links ----
\* References through the Parameters and Outputs of two nested stacks, resolved by `followPassed` in
\* src/core/cross-stack.ts for `resolveStacks` there and for `attach` in src/core/attach.ts.
\* Resources are 1 and 2 of the parent and 11 and 12 of the nested stacks; 21 and 22 are the nested
\* stacks' parameters, 31 and 32 their outputs. val[k] is what the value of k names.
EXTENDS Integers, FiniteSets
VARIABLES val, names, followed
vars == <<val, names, followed>>

Res == {1, 2, 11, 12}
Keys == {21, 22, 31, 32}
Grow(s) == s \cup UNION {val[x] : x \in s \cap Keys}
Reach(k) == Grow(Grow(Grow(Grow(val[k]))))

Init == /\ \E p1, p2 \in SUBSET {1, 2, 31, 32}, o1 \in SUBSET {11, 21}, o2 \in SUBSET {12, 22} :
             val = [k \in Keys |-> CASE k = 21 -> p1 [] k = 22 -> p2 [] k = 31 -> o1 [] OTHER -> o2]
        \* `resolveStacks` stops with an error on a cycle (INV-56).
        /\ \A k \in Keys : k \notin Reach(k)
        /\ names = [k \in Keys |-> {}] /\ followed = {}

Names(x) == IF x \in Res THEN {x} ELSE names[x]
\* A reference is followed after those in its value; which of the ready ones comes first is open.
Follow == \E k \in Keys \ followed :
            /\ val[k] \cap Keys \subseteq followed
            /\ names' = [names EXCEPT ![k] = UNION {Names(x) : x \in val[k]}]
            /\ followed' = followed \cup {k}
            /\ UNCHANGED val
Next == Follow \/ (followed = Keys /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Follow)

Ends == <>(followed = Keys)
\* The references that resolve are those that name exactly one resource in all, and to that one.
Resolved(k) == IF Cardinality(names[k]) = 1 THEN names[k] ELSE {}
Named(k) == LET s == Reach(k) \cap Res IN IF Cardinality(s) = 1 THEN s ELSE {}
ExactlyOne == \A k \in followed : Resolved(k) = Named(k)
====
