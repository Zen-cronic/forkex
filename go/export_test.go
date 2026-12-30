package forkex

// Hold makes the operations of an epoch from one number to another open in this client, as if it had claimed them itself.
// To do so takes minutes for 10,000, because each claim names those before it.
func (c *Client) Hold(epoch string, from, to int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for seq := from; seq <= to; seq++ {
		op := &operation{epoch: epoch, seq: seq}
		c.take(op)
		c.open[op.key()] = op
	}
	c.last = max(c.last, to)
}

// Drop forgets them, as when their settlements were acknowledged.
func (c *Client) Drop(epoch string, from, to int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for seq := from; seq <= to; seq++ {
		delete(c.open, (&operation{epoch: epoch, seq: seq}).key())
	}
}
