// Package fstools implements native-compatible Read, Write and Edit tools.
//
// Tools keep no session state. The worker remembers the whole-file SHA-256 from
// each successful ReadResult, keyed by resolved path within a session, and
// sends it as expected_sha256 on Write and Edit. An absent hash means never
// read in that session. Edit adds native's context-current parenthetical
// whenever a hash is sent, while native adds it only when the session holds the
// whole file (tests/parity/NATIVE-BEHAVIOR.md); the hash alone cannot express a
// partially read file whose changes are still checked. Successful writes and
// edits return the resulting hash so the worker can advance its view. The
// worker owns that policy and path identity; the daemon only compares the
// supplied hash with the current bytes. Hashes are always calculated over raw
// file bytes. Model-visible output omits the CLI token suffix.
// Reads may include images alongside text for notebooks and PDFs. PDF
// reads need Poppler on the device for page counts, text and JPEG rendering.
//
// Read decodes UTF-8, BOM-marked UTF-16LE and some unmarked LE text. Invalid UTF-8 is displayed with
// replacement runes and an encoding notice; malformed UTF-16LE is displayed
// with replacement runes. Files with a measured binary extension are refused
// whatever their content; other files with NUL bytes in their first 8000 raw
// bytes are read as text with a NUL notice, which Edit and Write refuse. One CR
// before a line ending, or at the end of the file, is not displayed, and the
// body loses trailing whitespace. A leading UTF-8 byte-order mark is an
// encoding marker like the UTF-16LE one: it is not displayed, Edit cannot match
// it, and Write and Edit keep it. Edit refuses odd-length UTF-16LE. Write can replace
// it, preserving the UTF-16LE marker. Outside .md
// and .mdx files, Write content and Edit replacement text for a non-empty file
// lose trailing whitespace on every line. Read deliberately rejects FIFOs and
// sockets before opening them instead of reproducing native's indefinite block
// on an unwritten FIFO; character devices are read through a bounded,
// cancelable goroutine. Ranged Read retains only selected lines and caps their
// decoded line-content payload at 3,200,000 bytes, excluding line numbers,
// tabs, separating newlines, and line endings.
//
// Edit and Write reject existing files larger than 256 MiB. Before allocating a
// replacement, Edit also computes the result size from the match count and
// rejects a result over 256 MiB; with replace_all=false, only one replacement
// counts toward that check.
//
// Edit matches old_string literally. When no literal match exists, curly double
// or single quotes in the file match straight quotes in old_string, and
// straight quotes in new_string take the corresponding curly style when the
// matched text used them. Files are normalized to LF for matching, while
// old_string and new_string are used as given. Adjacent affected lines form
// one block. For mixed endings Edit aligns whole lines (including a final
// LF if present) by longest common subsequence. Equal lines are consumed
// immediately and copied from the original. Ties skip the old line first.
// A trailing insertion extends the alignment over following whole lines
// that repeat the inserted lines one for one. It stops at the next match,
// at the first line that differs, once the inserted text's own lines are
// used up, or at the budget.
//
// A changed run expands LF to CRLF only if CRLF outnumbers bare LF in
// the first 4096 UTF-16 units and every removed terminator was CRLF.
// An insertion or an unterminated last line also requires the preceding
// line's CRLF (the following line at the start, if available). Otherwise
// the replacement keeps its supplied endings. CR CR LF surviving as CRLF
// after normalization triggers the single-ending whole-file path instead.
//
// Per block, each side may have at most 4096 lines and their product may
// be at most 1,048,576. Above either bound the whole block is one changed
// run, so equal lines inside it may change endings. No alignment table
// is allocated on that path. Text outside the block stays intact. The
// bounds are per block: many near-limit blocks in one replace_all allocate
// more in total (128 blocks of 1024 lines allocated about 281 MB, transient).
//
// Known deviations from native, in line endings only (content is always
// correct; see tests/parity/NATIVE-BEHAVIOR.md). With several equally long
// alignments of repeated lines, the tie rule can keep a different copy's
// ending: in "a\r\na\nb\r\n", replacing "a\na\nb" with "X\na\nb" gives
// "X\r\na\nb\r\n", native "X\r\na\r\nb\r\n". An insertion followed by a run
// of equal lines extends only as far as the inserted lines, while native
// moves it after the whole run: in "a\r\nb\nb\r\nc\n", replacing "a" with
// "a\nb" gives "a\r\nb\nb\nb\r\nc\n", native "a\r\nb\nb\r\nb\nc\n".
//
// An empty replacement also deletes the LF that follows the matched text. An empty
// old_string writes new_string as the whole content of a missing or empty file;
// a non-empty file is an error, reported before any encoding check.
package fstools
