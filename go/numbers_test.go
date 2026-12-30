package forkex

import (
	"math/rand"
	"testing"
)

func TestNumbers_AreASetThatStaysSmall(t *testing.T) {
	t.Parallel()
	const many = 2_000
	random := rand.New(rand.NewSource(1))
	var n numbers
	known := map[int64]bool{}
	for range 10 * many {
		number := 1 + random.Int63n(many)
		if added := n.add(number); added == known[number] {
			t.Fatalf("add(%d) is %v, and it was there: %v", number, added, known[number])
		}
		known[number] = true
		for i := 1; i < len(n); i++ {
			if n[i-1].to+1 >= n[i].from {
				t.Fatalf("the runs %v and %v are not apart", n[i-1], n[i])
			}
		}
	}
	for number := int64(1); number <= many; number++ {
		n.add(number)
	}
	if len(n) != 1 || n[0] != (run{1, many}) {
		t.Errorf("all of 1 to %d are kept as %v", many, n)
	}
}
