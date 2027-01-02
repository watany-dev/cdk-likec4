---- MODULE Stages ----
\* `attachAcrossStages` in src/core/attach.ts for two Stages: it keeps every accessory that the Stages
\* fold differently, until they agree, then tries once to fold each kept one again, in any order here.
\* Elements are numbered as in Attach.tla. With Ordered, no accessories use each other in a cycle.
EXTENDS Integers, FiniteSets
CONSTANTS A, O, Ordered
VARIABLES here, users, kept, tried, phase
vars == <<here, users, kept, tried, phase>>

Acc == 1..A
N == 1..(A + O)
S == {1, 2}
Lists == {f \in [Acc -> SUBSET N] :
  \A a \in Acc : IF Ordered THEN \A u \in f[a] : u > a ELSE a \notin f[a]}

Final(o, u) == IF u \in Acc /\ o[u] # 0 THEN o[u] ELSE u
Chosen(s, k, o) == [a \in Acc |->
  LET f == {Final(o, u) : u \in users[s][a]} IN
  IF a \in here[s] /\ a \notin k /\ Cardinality(f) = 1 /\ a \notin f THEN CHOOSE x \in f : TRUE ELSE 0]
Settle(c) == [a \in Acc |-> IF c[a] \in Acc /\ c[c[a]] # 0 THEN 0 ELSE c[a]]
R(s, k, o) == Settle(Chosen(s, k, o))
\* Three accessories settle within four rounds (the `Terminates` case of Attach.tla).
Fold(s, k) == R(s, k, R(s, k, R(s, k, R(s, k, [a \in Acc |-> 0]))))
Disagree(k) == LET one == Fold(1, k) two == Fold(2, k) IN
  {a \in here[1] \cap here[2] : one[a] # two[a]}

Init == /\ here \in [S -> SUBSET Acc]
        /\ users \in [S -> Lists]
        /\ \A s \in S, a \in Acc : /\ (a \notin here[s] => users[s][a] = {})
                                   /\ users[s][a] \cap Acc \subseteq here[s]
        /\ kept = {} /\ tried = {} /\ phase = "grow"
Grow == /\ phase = "grow"
        /\ LET d == Disagree(kept) IN
           IF d = {} THEN phase' = "shrink" /\ UNCHANGED kept
           ELSE kept' = kept \cup d /\ UNCHANGED phase
        /\ UNCHANGED <<here, users, tried>>
Shrink == /\ phase = "shrink"
          /\ IF kept \ tried = {} THEN phase' = "done" /\ UNCHANGED <<kept, tried>>
             ELSE \E a \in kept \ tried :
                  /\ kept' = IF Disagree(kept \ {a}) = {} THEN kept \ {a} ELSE kept
                  /\ tried' = tried \cup {a} /\ UNCHANGED phase
          /\ UNCHANGED <<here, users>>
Next == Grow \/ Shrink \/ (phase = "done" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

\* INV-50: every Stage that has an accessory folds it into the same element.
Agree == phase = "done" => Disagree(kept) = {}
\* No accessory stays a box when every Stage would still agree without keeping it.
Maximal == phase = "done" => \A a \in kept : Disagree(kept \ {a}) # {}
====
