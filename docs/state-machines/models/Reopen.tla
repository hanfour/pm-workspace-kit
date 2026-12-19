---- MODULE Reopen ----
CONSTANT Guarded
VARIABLES write, read
vars == <<write, read>>
Init == write = "Saving" /\ read = "Idle"
Select == /\ read = "Idle"
          /\ read' = IF Guarded /\ write = "Saving" THEN "Waiting" ELSE "Reading"
          /\ UNCHANGED write
Commit == /\ write = "Saving" /\ write' = "Saved" /\ UNCHANGED read
Resume == /\ read = "Waiting" /\ write = "Saved" /\ read' = "Reading" /\ UNCHANGED write
Receive == /\ read = "Reading"
           /\ read' = IF write = "Saving" THEN "Stale" ELSE "Fresh"
           /\ UNCHANGED write
Finish == /\ write = "Saved" /\ read \in {"Fresh","Stale"} /\ UNCHANGED vars
Next == Select \/ Commit \/ Resume \/ Receive \/ Finish
Current == ~(write = "Saved" /\ read = "Stale")
====
