import Std

def smokeSum (x y : Nat) := x + y

theorem smokeUnique (x y : Nat) (hs : x + y = 10) (hd : x = y + 4) :
    x = 7 ∧ y = 3 := by
  omega

#guard smokeSum 7 3 == 10
#print axioms smokeUnique
