package forkex_test

import (
	"slices"
	"testing"
)

func TestGO3_ACopyGoesOnInTheEpochItIsGiven(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, told := newClient(l.URL, "copy")
	call(t, c, "msg-1")
	finish := open(t, c) // the second operation is under way at the capture
	l.becomeCopy()
	before := len(l.claims())
	if key := call(t, c, "msg-3"); key == "" {
		t.Error("a copy's first operation has no claim, and the ledger can be reached")
	}
	call(t, c, "msg-4")
	claims := l.claims()[before:]
	if len(claims) != 3 {
		t.Fatalf("%d claims for two operations of a copy, not 3", len(claims))
	}
	for i, want := range []struct {
		epoch string
		last  int
	}{{epochOf("copy", 1), 2}, {epochOf("copy", 2), 0}, {epochOf("copy", 2), 1}} {
		if claims[i].epoch() != want.epoch || claims[i].Last != want.last {
			t.Errorf("claim %d of the copy is at %s and %d, not at %s and %d", i+1, claims[i].epoch(), claims[i].Last, want.epoch, want.last)
		}
		if !slices.Contains(claims[i].Open, epochOf("copy", 1)+"#2") {
			t.Errorf("claim %d of the copy tells of %v open operations, not of the second one", i+1, claims[i].Open)
		}
	}
	finish("msg-2")
	closed(t, c)
	settle := lastOf(t, l.settles())
	if settle.operation() != epochOf("copy", 1)+"#2" || settle.Current != epochOf("copy", 2) || settle.Last != 2 || settle.response() != "msg-2" {
		t.Errorf("the operation of before the capture is settled with %s", settle.Raw)
	}
	present := lastOf(t, l.presents())
	if present.epoch() != epochOf("copy", 2) || present.Last != 2 {
		t.Errorf("the close is at %s and %d, not at the second epoch and 2", present.epoch(), present.Last)
	}
	if present.Came == nil || *present.Came != (came{epochOf("copy", 1), 2}) {
		t.Errorf("the close says that the copy came from %v, not from the first epoch and 2", present.Came)
	}
	if len(present.Open) != 0 {
		t.Errorf("the close tells of %v open operations, and all are settled", present.Open)
	}
	if told.count() != 0 {
		t.Errorf("%d problems told, and to be a copy is none", told.count())
	}
}

func TestGO3_AMachineThatIsNoCopySaysSo(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "original")
	call(t, c, "msg-1")
	call(t, c, "msg-2")
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Came != nil || present.epoch() != epochOf("original", 1) || present.Last != 2 {
		t.Errorf("the close is %s", present.Raw)
	}
}

func TestGO3_ACopyOfACopyTellsWhereItLearnedItLast(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "twice")
	allClaimed(t, callAll(t, c, "source", 3))
	l.becomeCopy()
	call(t, c, "child-1")
	call(t, c, "child-2")
	l.becomeCopy()
	call(t, c, "grandchild-1")
	closed(t, c)
	present := lastOf(t, l.presents())
	if present.epoch() != epochOf("twice", 3) || present.Last != 1 {
		t.Errorf("the close is at %s and %d, not at the third epoch and 1", present.epoch(), present.Last)
	}
	if present.Came == nil || *present.Came != (came{epochOf("twice", 2), 2}) {
		t.Errorf("the close says that the copy came from %v, not from the second epoch and 2", present.Came)
	}
}

func TestGO3_ManyOperationsLearnItAtOnce(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "many-learn")
	allClaimed(t, callAll(t, c, "source", 5))
	l.becomeCopy()
	allClaimed(t, callAll(t, c, "child", 30))
	closed(t, c)
	epochs, granted, _ := l.books(epochOf("many-learn", 2))
	if epochs != 2 {
		t.Errorf("one copy has %d epochs with its source's, not 2", epochs)
	}
	if granted != 30 {
		t.Errorf("%d operations granted to the copy, not 30", granted)
	}
	present := lastOf(t, l.presents())
	if present.Came == nil || *present.Came != (came{epochOf("many-learn", 1), 5}) {
		t.Errorf("the close says that the copy came from %v, not from the first epoch and 5", present.Came)
	}
}

func TestGO3_ACopyThatHadNoClaimYetIsAMachineOfItsOwn(t *testing.T) {
	t.Parallel()
	l := newLedger(t)
	c, _ := newClient(l.URL, "early")
	l.becomeCopy()
	call(t, c, "msg-1")
	closed(t, c)
	if present := lastOf(t, l.presents()); present.Came != nil || present.epoch() != epochOf("early", 1) {
		t.Errorf("the close is %s", present.Raw)
	}
}
