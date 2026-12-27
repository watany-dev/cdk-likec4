---- MODULE Attach ----
\* `settle` and `agreedOwners` in src/core/attach.ts: which element each accessory folds into, for the
\* Stages of one logical module together.
\* Accessories are 1..A and other elements A+1..A+O. here[s] are the accessories of Stage s,
\* users[s][a] the elements that use a there, and can[a] those whose type may own it: with AnyOwner,
\* all of them, as for a security group. With Ordered, no accessories use each other in a cycle.
EXTENDS Integers, FiniteSets, Sequences
CONSTANTS Stages, A, O, AnyOwner, Ordered, MaxRound
VARIABLES here, users, can, answers, cyclic, round, done
vars == <<here, users, can, answers, cyclic, round, done>>

S == 1..Stages
Acc == 1..A
N == 1..(A + O)
Others == {f \in [Acc -> SUBSET N] : \A a \in Acc : a \notin f[a]}
Lists == IF Ordered THEN {f \in Others : \A a \in Acc : \A u \in f[a] : u > a} ELSE Others
Nobody == [a \in Acc |-> 0]
owner == answers[Len(answers)]

Final(u) == IF u \in Acc /\ owner[u] # 0 THEN owner[u] ELSE u
Ends(s, a) == {Final(u) : u \in users[s][a]}
\* The owner that Stage s gives a, or a itself when it stays there.
Gives(s, a) == LET e == Ends(s, a) IN
  IF Cardinality(e) = 1 /\ a \notin e /\ e \subseteq can[a] THEN CHOOSE x \in e : TRUE ELSE a
Given(a) == {Gives(s, a) : s \in {t \in S : a \in here[t]}}
Agreed(a) == LET g == Given(a) IN
  IF Cardinality(g) = 1 /\ a \notin g THEN CHOOSE x \in g : TRUE ELSE 0
Round == [a \in Acc |-> IF a \in cyclic THEN 0 ELSE Agreed(a)]

Init == /\ here \in IF Stages = 1 THEN {[s \in S |-> Acc]} ELSE [S -> SUBSET Acc]
        /\ users \in [S -> Lists]
        /\ \A s \in S, a \in Acc : /\ (a \notin here[s] => users[s][a] = {})
                                   /\ users[s][a] \cap Acc \subseteq here[s]
        /\ can \in IF AnyOwner THEN {[a \in Acc |-> N \ {a}]} ELSE Others
        /\ answers = <<Nobody>> /\ cyclic = {} /\ round = 0 /\ done = FALSE
Step == /\ ~done
        /\ LET next == Round
               back == {i \in 1..Len(answers) : answers[i] = next} IN
           IF next = owner THEN done' = TRUE /\ UNCHANGED <<answers, cyclic>>
           ELSE /\ done' = FALSE
                /\ IF back = {} THEN answers' = Append(answers, next) /\ UNCHANGED cyclic
                   ELSE /\ cyclic' = cyclic \cup {a \in Acc : \E i \in 1..Len(answers) :
                             (\E b \in back : i >= b) /\ answers[i][a] # next[a]}
                        /\ answers' = <<Nobody>>
        /\ round' = round + 1
        /\ UNCHANGED <<here, users, can>>
Next == Step \/ (done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

\* The loop is deterministic, so a bound on its rounds means that it ends.
Terminates == round <= MaxRound
\* INV-19: an accessory folds into an element that does not fold away itself.
OwnersStay == done => \A a \in Acc : owner[a] \in Acc => owner[owner[a]] = 0
\* INV-50: every Stage that has an accessory which folds gives it that owner.
Agree == done => \A a \in Acc : owner[a] # 0 => Given(a) = {owner[a]}
\* Without cycles, no accessory stays a box when every Stage gives it one owner.
Maximal == done => \A a \in Acc : owner[a] = 0 => Agreed(a) = 0
\* Without cycles, `settle` never has to keep an accessory.
NeverCyclic == cyclic = {}
====
