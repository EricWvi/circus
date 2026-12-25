// Package terminal owns interactive shells across device link changes.
package terminal

import (
	"bytes"
	"strings"
	"unicode"
	"unicode/utf8"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
)

const (
	capacity  = 1 << 20
	window    = 256 << 10
	frameSize = 32 << 10
)

type ring struct {
	data [capacity]byte
	end  uint64
}

func (r *ring) append(p []byte) {
	r.end += uint64(len(p))
	if len(p) > capacity {
		p = p[len(p)-capacity:]
	}
	start := (r.end - uint64(len(p))) % capacity
	n := copy(r.data[start:], p)
	copy(r.data[:], p[n:])
}

type cursor struct {
	pos, ack      uint64
	reset, replay bool
}

func (c *cursor) next(r *ring) *pb.TerminalOutput {
	if !c.reset && c.pos-c.ack >= window {
		return nil
	}
	oldest := max(r.end, capacity) - capacity
	if c.reset || c.pos < oldest || c.pos > r.end {
		// Carry any unconsumed bytes across a gap. Repeated resets must
		// never create extra credit for a stalled reader.
		outstanding := c.pos - c.ack
		if c.reset || c.pos > r.end {
			outstanding = 0
		}
		c.reset = true
		c.replay = true
		c.pos = oldest
		c.ack = oldest - outstanding
	}
	n := min(frameSize, r.end-c.pos, window-(c.pos-c.ack))
	if n == 0 && !c.reset {
		return nil
	}
	out := &pb.TerminalOutput{Offset: c.pos, Reset_: c.reset, Data: make([]byte, n)}
	i := copy(out.Data, r.data[c.pos%capacity:])
	copy(out.Data[i:], r.data[:])
	c.pos += n
	c.reset = false
	return out
}

// The parser keeps only the prefix that can contribute to a title.
type osc struct {
	state   int
	text    []rune
	pending []byte
}

func (o *osc) feed(p []byte, set func(string)) {
	for len(p) > 0 {
		if o.state == 0 {
			i := bytes.IndexByte(p, 27)
			if i < 0 {
				return
			}
			p = p[i:]
		}
		b := p[0]
		p = p[1:]
		if b == 27 {
			if o.state == 4 {
				o.state = 5
			} else {
				o.state = 1
			}
			continue
		}
		switch o.state {
		case 1:
			o.state = 0
			if b == ']' {
				o.state = 2
			}
		case 2:
			o.state = 0
			if b == '0' || b == '2' {
				o.state = 3
			}
		case 3:
			o.state = 0
			if b == ';' {
				o.state = 4
				o.text = o.text[:0]
				o.pending = o.pending[:0]
			}
		case 4, 5:
			if b == 7 || o.state == 5 && b == '\\' {
				set(strings.TrimSpace(string(o.text)))
				o.state = 0
				continue
			}
			if o.state == 5 {
				o.state = 0
				if b == ']' {
					o.state = 2
				}
				continue
			}
			if len(o.text) >= 256 {
				continue
			}
			o.pending = append(o.pending, b)
			for utf8.FullRune(o.pending) {
				v, n := utf8.DecodeRune(o.pending)
				o.pending = o.pending[n:]
				if !unicode.IsControl(v) && (len(o.text) > 0 || !unicode.IsSpace(v)) && len(o.text) < 256 {
					o.text = append(o.text, v)
				}
			}
		}
	}
}
